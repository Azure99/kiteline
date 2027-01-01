import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import type { GitDiff, GitDiffFile, GitDiffFiles, GitDiffSource } from "@kiteline/shared/protocol";
import {
  locateAfterUpdate,
  reviewSnapshot,
  revisionAt,
  showReviewFile,
  type ReviewSnapshot,
  type ReviewPatch,
  type ReviewBody,
} from "../src/git/review";
import {
  diffPage,
  openPage,
  selectReviewFile,
  type DiffPage,
  type ReadingPosition,
  type WorkPage,
  type WorkPagesState,
} from "../src/workspace/pages";
import {
  checkReview,
  readDiffFiles,
  readReviewFile,
  reviewReadOptions,
} from "../src/git/review-reader";
import type { ReadHandle } from "../src/lib/read-controller";
import { createReadControllerFixture, type ReadControllerFixture } from "./support/read-controller";
import { deferred } from "./connection-transport";
import { serveRpc, succeed } from "./support/rpc-http";

afterEach(() => vi.unstubAllGlobals());

const previousHead = "a".repeat(40);
const proposed = "b".repeat(40);
const repo = { deviceId: "local", workspaceId: "workspace", repoId: "app" };
const file = { path: "src/app.ts", status: "M" };
const lineHeight: number = 18;

const patch: GitDiff = {
  summary: { ...file, binary: false },
  patch: "-old\n+new",
  truncated: false,
  version: "reviewed",
};

function fileList(files: GitDiffFile[]): GitDiffFiles {
  return {
    files,
    totalCount: files.length,
    listToken: "current",
  };
}

interface ReviewReader {
  current(): DiffPage;
  show(page: DiffPage, firstVisible?: number): void;
  idle(): Promise<void>;
  queueRefresh(): void;
}

function reviewReader(initial: DiffPage, mode: "manual" | "follow" = "manual"): ReviewReader {
  const host: ReadControllerFixture = createReadControllerFixture();

  onTestFinished(host.dispose);
  let page: DiffPage = initial;
  let first: number = 0;

  function options(): ReturnType<typeof reviewReadOptions> {
    const visible = { first, last: first };

    return reviewReadOptions({
      repo,
      page,
      active: true,
      visible,
      observe: mode === "follow" ? () => ({ following: true, visible }) : undefined,
      onReplace(id, change) {
        expect(id).toBe(initial.id);
        show(change(page));
      },
    });
  }

  const reader: ReadHandle = host.register({ ...options(), enabled: false });

  function show(next: DiffPage, firstVisible: number = first): void {
    page = next;
    first = firstVisible;
    reader.update(options());
  }

  show(initial);

  return {
    current: () => page,
    show,
    idle: () => reader.idle(),
    queueRefresh: reader.queueRefresh,
  };
}

test("a stale page offset restarts the review without mixing lists", async () => {
  vi.stubGlobal("window", new EventTarget());
  const firstRead = fileList([{ path: "old.ts", status: "A" }]);
  const newFiles = [file, { path: "src/types.ts", status: "A" }];
  let changed = false;

  await serveRpc(
    (request, response) => {
      if (request.params.expectedListToken === "outdated") {
        changed = true;

        response.end(
          JSON.stringify({
            id: request.id,
            outcome: "failed",
            error: { code: "conflict", message: "Files changed" },
          }),
        );

        return;
      }

      if (!changed) {
        succeed(response, request, {
          ...firstRead,
          nextOffset: 1,
          totalCount: 2,
          listToken: "outdated",
        });

        return;
      }

      const offset = Number(request.params.offset ?? 0);
      const page = fileList(newFiles.slice(offset, offset + 1));

      succeed(response, request, {
        ...page,
        nextOffset: offset === 0 ? 1 : undefined,
        totalCount: 2,
      });
    },
    async () => {
      const list = await readDiffFiles(repo, { side: "worktree" }, new AbortController().signal);

      expect(list.files).toEqual(newFiles);
    },
  );
});

test("a deletion and its untracked replacement have distinct destinations", () => {
  const deleted = { path: file.path, status: "D" };
  const created = { path: file.path, status: "?" };
  const original = reviewSnapshot(fileList([deleted, created]));
  const reordered = reviewSnapshot(fileList([created, deleted]));

  expect(locateAfterUpdate(original, reordered, deleted)?.file).toEqual(deleted);

  expect(locateAfterUpdate(original, reordered, created)?.file).toEqual(created);
});

test.each(["?", "A"])(
  "clicking a replacement marked %s updates a page that still lists its deletion",
  (status: string): void => {
    const deleted = { path: "second.txt", status: "D" };
    const created = { path: deleted.path, status };
    const next = { path: "third.txt", status: "M" };
    const page = diffPage(repo.repoId, { side: "worktree" });
    const request = diffPage(repo.repoId, page.target);

    page.review = reviewSnapshot(fileList([deleted, next]));

    const opened: WorkPagesState = openPage({ items: [page], active: page.id }, request, {
      file: created,
    });

    expect(opened.items).toEqual([
      { ...page, update: { status: "pending", requestedFile: created } },
    ]);

    const refreshed = reviewSnapshot(fileList([next, created]));

    expect(locateAfterUpdate(page.review, refreshed, deleted)?.file).toEqual(next);
  },
);

test.each(["A", "M"])(
  "an untracked file keeps its position when its worktree status changes to or from %s",
  (status: string): void => {
    const untracked = { path: "second.txt", status: "?" };
    const tracked = { path: untracked.path, status };
    const next = { path: "third.txt", status: "?" };
    const page = diffPage(repo.repoId, { side: "worktree" });
    const request = diffPage(repo.repoId, page.target);

    page.review = reviewSnapshot(fileList([untracked, next]));

    const pages: WorkPagesState = openPage({ items: [page], active: page.id }, request, {
      file: tracked,
    });

    expect(pages.items).toEqual([{ ...page, position: { file: tracked, offset: 0 } }]);

    const refreshed = reviewSnapshot(fileList([tracked, next]));

    expect(locateAfterUpdate(refreshed, page.review, tracked)?.file).toEqual(untracked);

    expect(locateAfterUpdate(page.review, refreshed, untracked)?.file).toEqual(tracked);
  },
);

test("a partial commit keeps the open list, then updates to the next surviving file in the old order", async () => {
  vi.stubGlobal("window", new EventTarget());

  const page = diffPage(repo.repoId, { side: "worktree" });
  const next = { path: "src/types.ts", status: "M" };
  const last = { path: "src/view.ts", status: "M" };
  const inserted = { path: "new.ts", status: "?" };

  const before: ReviewSnapshot = showReviewFile(
    reviewSnapshot(fileList([file, next, last])),
    file,
    {
      shown: patch,
    },
  );

  const after = { ...fileList([inserted, last, next]), listToken: "committed" };
  const signal = new AbortController().signal;

  page.review = before;
  page.position = { file, offset: lineHeight };

  await serveRpc(
    (request, response) => {
      if (request.method === "git.diffFiles") {
        succeed(response, request, after);
      } else {
        succeed(response, request, {
          ...patch,
          summary: { ...patch.summary, path: request.params.path },
        });
      }
    },
    async () => {
      expect(await checkReview(repo, page.target, before, signal)).toBe(true);
      expect(page.review?.list.files).toEqual([file, next, last]);
      expect(page.review?.sections[0]?.shown).toEqual(patch);

      const reader: ReviewReader = reviewReader({ ...page, update: { status: "pending" } });

      await reader.idle();
      const updated: DiffPage = reader.current();

      expect(updated.position).toEqual({ file: next, offset: 0 });
      expect(updated.review?.list).toEqual(after);
      expect(updated.update).toBeUndefined();

      expect(locateAfterUpdate(before, reviewSnapshot(fileList([next])), last)?.file).toEqual(next);

      expect(locateAfterUpdate(before, reviewSnapshot(fileList([])), last)).toBeUndefined();
    },
  );
});

test("a worktree edit changes the open patch without changing the list token", async (): Promise<void> => {
  const signal: AbortSignal = new AbortController().signal;
  const list: GitDiffFiles = fileList([file]);
  const review: ReviewSnapshot = showReviewFile(reviewSnapshot(list), file, { shown: patch });
  const target: GitDiffSource = { side: "worktree" };
  let current: GitDiff = patch;

  await serveRpc(
    (request, response) => {
      succeed(response, request, request.method === "git.diffFiles" ? list : current);
    },
    async (): Promise<void> => {
      expect(await checkReview(repo, target, review, signal)).toBe(false);
      current = { ...patch, patch: "-old\n+revised", version: "revised" };
      expect(await checkReview(repo, target, review, signal)).toBe(true);

      expect(review.sections.find((section) => section.file.path === file.path)?.shown).toEqual(
        patch,
      );
    },
  );
});

test.each([
  { decision: "follow", jump: "none" },
  { decision: "pause", jump: "none" },
  { decision: "follow", jump: "listed file" },
  { decision: "pause", jump: "listed file" },
] as const)(
  "a worktree check reads the patch once and respects $decision (jump to $jump)",
  async ({ decision, jump }): Promise<void> => {
    const host: ReadControllerFixture = createReadControllerFixture();

    onTestFinished(host.dispose);

    const list: GitDiffFiles = fileList([file]);
    const replacement: GitDiff = { ...patch, patch: "-old\n+revised", version: "revised" };
    let page: DiffPage = diffPage(repo.repoId, { side: "worktree" });

    page.review = showReviewFile(reviewSnapshot(list), file, { shown: patch });

    if (jump === "listed file") {
      page.update = { status: "missing" };
    }

    let following: boolean = true;
    const reads: string[] = [];

    await serveRpc(
      (request, response) => {
        reads.push(request.method);
        if (request.method === "git.diffFiles") {
          succeed(response, request, list);

          return;
        }

        if (page.update?.status === "missing") {
          page = selectReviewFile(page, file);
        }

        following = decision === "follow";
        succeed(response, request, replacement);
      },
      async (): Promise<void> => {
        const reader: ReadHandle = host.register(
          reviewReadOptions({
            repo,
            page,
            active: true,
            visible: { first: 0, last: 0 },
            observe: () => ({ following, visible: { first: 0, last: 0 } }),
            onReplace(id, change) {
              expect(id).toBe(page.id);
              page = change(page);
            },
          }),
        );

        await reader.idle();
        expect(reads).toEqual(["git.diffFiles", "git.diff"]);
        expect(page.update).toBeUndefined();
        expect(page.review?.changed).toBe(decision === "pause");
        expect(page.review?.sections[0]?.shown).toEqual(decision === "pause" ? patch : replacement);
      },
    );
  },
);

test("a list change does not repeat split layout for an unchanged visible file", async (): Promise<void> => {
  const host: ReadControllerFixture = createReadControllerFixture();

  onTestFinished(host.dispose);

  const list: GitDiffFiles = fileList([file]);
  const next: GitDiffFile = { path: "src/types.ts", status: "M" };
  const expanded: GitDiffFiles = { ...fileList([file, next]), listToken: "expanded" };
  const review: ReviewSnapshot = showReviewFile(reviewSnapshot(list), file, { shown: patch });
  const visible = { first: 0, last: 0 };
  const prepare = vi.fn(async (value: ReviewPatch): Promise<ReviewPatch> => value);
  let page: DiffPage = { ...diffPage(repo.repoId, { side: "worktree" }), review };

  await serveRpc(
    (request, response) => {
      succeed(response, request, request.method === "git.diffFiles" ? expanded : patch);
    },
    async (): Promise<void> => {
      const reader: ReadHandle = host.register(
        reviewReadOptions({
          repo,
          page,
          active: true,
          visible,
          prepare,
          observe: () => ({ following: true, visible, prepare }),
          onReplace(id, apply) {
            expect(id).toBe(page.id);
            page = apply(page);
          },
        }),
      );

      await reader.idle();
      expect(page.review?.list).toEqual(expanded);
      expect(page.review?.sections[0]?.shown).toEqual(patch);
      expect(prepare).not.toHaveBeenCalled();
    },
  );
});

test.each(["layout", "visible content"] as const)(
  "a change in %s while preparing split rows keeps the old review",
  async (change): Promise<void> => {
    const host: ReadControllerFixture = createReadControllerFixture();

    onTestFinished(host.dispose);

    const next: GitDiffFile = { path: "src/types.ts", status: "M" };
    const list: GitDiffFiles = fileList([file, next]);
    const visible = { first: 0, last: 1 };
    const replacement: GitDiff = { ...patch, version: "revised", patch: "-old\n+revised" };
    const initial: ReviewSnapshot = showReviewFile(reviewSnapshot(list), file, { shown: patch });
    let page: DiffPage = { ...diffPage(repo.repoId, { side: "worktree" }), review: initial };
    let split: boolean = true;

    async function prepare(value: ReviewPatch): Promise<ReviewPatch> {
      expect(page.review).toBe(initial);
      if (change === "layout") {
        split = false;

        return value;
      }

      const shown: GitDiff = { ...patch, summary: { ...patch.summary, ...next } };

      page = { ...page, review: showReviewFile(initial, next, { shown }) };

      return value;
    }

    await serveRpc(
      (request, response) => {
        succeed(response, request, request.method === "git.diffFiles" ? list : replacement);
      },
      async (): Promise<void> => {
        const reader: ReadHandle = host.register(
          reviewReadOptions({
            repo,
            page,
            active: true,
            visible,
            prepare,
            observe: () => ({ following: true, visible, prepare: split ? prepare : undefined }),
            onReplace(id, apply) {
              expect(id).toBe(page.id);
              page = apply(page);
            },
          }),
        );

        await reader.idle();
        expect(page.review?.changed).toBe(true);
        expect(page.review?.sections[0]?.shown).toEqual(patch);
        if (change === "visible content") {
          expect(page.review?.sections[1]?.shown?.summary.path).toBe(next.path);
        }
      },
    );
  },
);

test.each(["initial load", "update"])(
  "a new path clicked during %s requires a fresh list and takes precedence over scrolling",
  async (phase: string): Promise<void> => {
    const added: GitDiffFile = { path: "src/types.ts", status: "?" };
    const initial: DiffPage = diffPage(repo.repoId, { side: "worktree" });

    if (phase === "update") {
      initial.review = reviewSnapshot(fileList([file]));
      initial.position = { file, offset: 0 };
      initial.update = { status: "pending" };
    }

    const firstRead = deferred<void>();
    const secondRead = deferred<void>();
    const finishFirst = deferred<void>();
    const finishSecond = deferred<void>();
    let lists: number = 0;

    await serveRpc(
      (request, response) => {
        lists++;
        if (lists === 1) {
          firstRead.resolve();
          void finishFirst.promise.then(() => succeed(response, request, fileList([file])));
        } else {
          secondRead.resolve();
          void finishSecond.promise.then(() => succeed(response, request, fileList([file, added])));
        }
      },
      async (): Promise<void> => {
        const reader: ReviewReader = reviewReader(initial);

        await firstRead.promise;

        const opened: WorkPagesState = openPage(
          { items: [initial], active: initial.id },
          diffPage(repo.repoId, initial.target),
          { file: added },
        );

        const selected: WorkPage | undefined = opened.items.find((item) => item.id === initial.id);

        if (selected?.kind !== "diff") {
          throw new Error("Expected the same review tab");
        }

        reader.show(selected);
        await secondRead.promise;

        if (phase === "update") {
          selected.position.offset = lineHeight;
        }

        finishFirst.resolve();
        finishSecond.resolve();
        await reader.idle();
        expect(reader.current().position).toEqual({ file: added, offset: 0 });
        expect(reader.current().review?.list.files).toEqual([file, added]);
        expect(lists).toBe(2);
      },
    );
  },
);

test("an absent selection keeps the old review until an ordinary update", async (): Promise<void> => {
  const added: GitDiffFile = { path: "src/types.ts", status: "?" };
  const page: DiffPage = diffPage(repo.repoId, { side: "worktree" });

  page.review = showReviewFile(reviewSnapshot(fileList([file])), file, { shown: patch });
  page.position = { file, offset: lineHeight };

  await serveRpc(
    (request, response) => succeed(response, request, fileList([])),
    async (): Promise<void> => {
      const reader: ReviewReader = reviewReader(selectReviewFile(page, added));

      await reader.idle();
      const missing: DiffPage = reader.current();

      expect(missing.review).toBe(page.review);
      expect(missing.position).toEqual(page.position);
      expect(missing.update?.status).toBe("missing");
      expect(selectReviewFile(missing, file).update).toBeUndefined();
      reader.show({ ...missing, update: { status: "pending" } });
      await reader.idle();
      expect(reader.current().review?.list.files).toEqual([]);
      expect(reader.current().review?.becameEmpty).toBe(true);
      expect(reader.current().update).toBeUndefined();
    },
  );
});

test("following changes keeps the current position and the missing file notice", async (): Promise<void> => {
  const page: DiffPage = diffPage(repo.repoId, { side: "worktree" });
  const replacement: GitDiff = { ...patch, version: "revised", patch: "-old\n+revised" };

  page.review = showReviewFile(reviewSnapshot(fileList([file])), file, { shown: patch });
  page.position = { file, offset: lineHeight };
  page.update = { status: "missing" };

  await serveRpc(
    (request, response) => {
      succeed(
        response,
        request,
        request.method === "git.diffFiles" ? fileList([file]) : replacement,
      );
    },
    async (): Promise<void> => {
      const reader: ReviewReader = reviewReader(page, "follow");

      await reader.idle();
      expect(reader.current().position).toEqual(page.position);
      expect(reader.current().review?.sections[0]?.shown).toEqual(replacement);
      expect(reader.current().update?.status).toBe("missing");
    },
  );
});

test("a failed jump keeps its target for a retry until another file is chosen", async (): Promise<void> => {
  const added: GitDiffFile = { path: "src/types.ts", status: "?" };
  const page: DiffPage = diffPage(repo.repoId, { side: "worktree" });

  page.review = reviewSnapshot(fileList([file]));
  page.position = { file, offset: 0 };
  let available: boolean = false;

  await serveRpc(
    (request, response) => {
      if (!available) {
        response.destroy();

        return;
      }

      succeed(response, request, fileList([file, added]));
    },
    async (): Promise<void> => {
      const reader: ReviewReader = reviewReader(selectReviewFile(page, added));

      await reader.idle();
      const failed: DiffPage = reader.current();

      expect(failed.update).toMatchObject({ status: "failed", requestedFile: added });
      expect(failed.position).toEqual(page.position);
      expect(selectReviewFile(failed, file).update).toBeUndefined();

      available = true;
      reader.show(selectReviewFile(failed, added));
      await reader.idle();
      expect(reader.current().position).toEqual({ file: added, offset: 0 });
      expect(reader.current().update).toBeUndefined();
    },
  );
});

test("an unreadable visible body retains the whole review and a retry uses the latest line", async (): Promise<void> => {
  const page: DiffPage = diffPage(repo.repoId, { side: "worktree" });
  const added: GitDiffFile = { path: "src/types.ts", status: "?" };
  const newOffset: number = lineHeight * 3;
  const retryBody = deferred<void>();
  const finishBody = deferred<void>();
  let failed: boolean = false;

  page.review = showReviewFile(reviewSnapshot(fileList([file])), file, { shown: patch });
  page.position = { file, offset: lineHeight };

  await serveRpc(
    (request, response) => {
      if (request.method === "git.diffFiles") {
        succeed(response, request, fileList([added, file]));
      } else if (!failed) {
        failed = true;

        response.end(
          JSON.stringify({
            id: request.id,
            outcome: "failed",
            error: { code: "io_error", message: "Permission denied" },
          }),
        );
      } else {
        retryBody.resolve();
        void finishBody.promise.then(() => succeed(response, request, patch));
      }
    },
    async (): Promise<void> => {
      const reader: ReviewReader = reviewReader({ ...page, update: { status: "pending" } });

      await reader.idle();
      const failure: DiffPage = reader.current();

      expect(failure.update?.status).toBe("failed");
      expect(failure.review).toBe(page.review);
      expect(failure.position).toEqual(page.position);

      reader.show({ ...failure, update: { status: "pending" } });
      await retryBody.promise;
      const previousReading: ReadingPosition = reader.current().position;

      previousReading.offset = newOffset;
      finishBody.resolve();
      await reader.idle();

      const updated: DiffPage = reader.current();

      previousReading.offset = 0;
      expect(updated.position).toEqual({ file, offset: newOffset });
      expect(updated.review?.list.files).toEqual([added, file]);

      expect(
        updated.review?.sections.find((entry) => entry.file.path === file.path)?.shown,
      ).toEqual(patch);

      expect(updated.update).toBeUndefined();
    },
  );
});

test("a late read error for a file that left the screen cannot block the update", async (): Promise<void> => {
  const page: DiffPage = diffPage(repo.repoId, { side: "worktree" });
  const next: GitDiffFile = { path: "src/next.ts", status: "M" };
  const reading = deferred<void>();
  const release = deferred<void>();
  const before: ReviewSnapshot = reviewSnapshot(fileList([file, next]));
  const nextPatch: GitDiff = { ...patch, summary: { ...patch.summary, ...next } };

  page.review = showReviewFile(before, file, { shown: patch });
  page.review = showReviewFile(page.review, next, { shown: nextPatch });
  page.position = { file, offset: 0 };
  page.update = { status: "pending" };

  await serveRpc(
    (request, response) => {
      if (request.method === "git.diffFiles") {
        succeed(response, request, { ...fileList([file, next]), listToken: "current revisions" });
      } else if (request.params.path === file.path) {
        reading.resolve();
        void release.promise.then(() => response.destroy());
      } else {
        succeed(response, request, nextPatch);
      }
    },
    async (): Promise<void> => {
      const reader: ReviewReader = reviewReader(page);

      await reading.promise;
      const nextIndex: number = before.list.files.indexOf(next);

      reader.show(selectReviewFile(reader.current(), next), nextIndex);
      release.resolve();
      await reader.idle();
      expect(reader.current().position.file).toEqual(next);
      expect(reader.current().review?.list.listToken).toBe("current revisions");
      expect(reader.current().update).toBeUndefined();
    },
  );
});

test.each(["failed", "succeeded"])(
  "navigating again retires a new-file request even if its late result is %s",
  async (outcome: string): Promise<void> => {
    const page: DiffPage = diffPage(repo.repoId, { side: "worktree" });
    const next: GitDiffFile = { path: "src/next.ts", status: "M" };
    const added: GitDiffFile = { path: "src/types.ts", status: "?" };
    const reading = deferred<void>();
    const release = deferred<void>();
    let lists: number = 0;

    page.review = reviewSnapshot(fileList([file, next]));
    page.position = { file, offset: 0 };

    await serveRpc(
      (request, response) => {
        lists++;
        if (lists > 1) {
          succeed(response, request, fileList([added, next]));

          return;
        }

        reading.resolve();

        void release.promise.then(() => {
          if (outcome === "failed") {
            response.destroy();
          } else {
            succeed(response, request, fileList([added]));
          }
        });
      },
      async (): Promise<void> => {
        // Keep the first request alive so both outcomes actually reach the page receiver.
        const host: ReadControllerFixture = createReadControllerFixture();
        const delivered = deferred<DiffPage>();
        let current: DiffPage = selectReviewFile(page, added);

        onTestFinished(host.dispose);

        host.register(
          reviewReadOptions({
            repo,
            page: current,
            active: true,
            visible: { first: 0, last: 0 },
            onReplace(id, change) {
              expect(id).toBe(page.id);
              delivered.resolve(change(current));
            },
          }),
        );

        await reading.promise;
        const reader: ReviewReader = reviewReader(selectReviewFile(current, next));

        await reader.idle();
        current = reader.current();
        release.resolve();

        const afterDelivery: DiffPage = await delivered.promise;

        expect(afterDelivery.position).toEqual({ file: next, offset: 0 });
        expect(afterDelivery.review?.list.files).toEqual([added, next]);
        expect(afterDelivery.update).toBeUndefined();
      },
    );
  },
);

test.each(["manual", "follow"] as const)(
  "a file lost during a %s refresh keeps the previous patch available for retry",
  async (mode): Promise<void> => {
    const page: DiffPage = diffPage(repo.repoId, { side: "worktree" });

    if (mode === "manual") {
      page.update = { status: "pending" };
    }

    const replacement: GitDiff = { ...patch, version: "revised", patch: "-old\n+revised" };
    let unavailable: boolean = true;
    const reads: string[] = [];

    page.review = showReviewFile(reviewSnapshot(fileList([file])), file, { shown: patch });
    page.review.changed = true;

    await serveRpc(
      (request, response) => {
        reads.push(request.method);
        if (request.method === "git.diffFiles") {
          succeed(response, request, fileList([file]));

          return;
        }

        if (!unavailable) {
          succeed(response, request, replacement);

          return;
        }

        unavailable = false;

        response.end(
          JSON.stringify({
            id: request.id,
            outcome: "failed",
            error: {
              code: "conflict",
              message: "Outdated",
              details: { reason: "change_unavailable" },
            },
          }),
        );
      },
      async (): Promise<void> => {
        const reader: ReviewReader = reviewReader(page, mode);

        await reader.idle();
        const failure: DiffPage = reader.current();

        expect(reads).toEqual(["git.diffFiles", "git.diff"]);
        expect(failure.review?.list.files).toEqual([file]);
        expect(failure.review?.sections[0]?.shown).toEqual(patch);

        if (mode === "manual") {
          expect(failure.update?.status).toBe("failed");
          reader.show({ ...failure, update: { status: "pending" } });
        } else {
          expect(failure.update).toBeUndefined();
          reader.queueRefresh();
        }

        await reader.idle();

        expect(reader.current().update).toBeUndefined();
        expect(reader.current().review?.sections[0]?.shown).toEqual(replacement);
      },
    );
  },
);

test("unsupported items and obsolete changes have distinct local results", async (): Promise<void> => {
  const directory: GitDiffFile = { path: "linked/", status: "?" };
  const source: GitDiffSource = { side: "worktree" };
  const signal: AbortSignal = new AbortController().signal;

  await serveRpc(
    (request, response) => {
      const unsupported: boolean = request.params.path === directory.path;

      response.end(
        JSON.stringify({
          id: request.id,
          outcome: "failed",
          error: unsupported
            ? { code: "unsupported", message: "Not a file" }
            : { code: "conflict", message: "Outdated", details: { reason: "change_unavailable" } },
        }),
      );
    },
    async (): Promise<void> => {
      const before: ReviewSnapshot = reviewSnapshot(fileList([directory, file]));
      const unavailable: ReviewBody = await readReviewFile(repo, source, directory, signal);
      const local: ReviewSnapshot = showReviewFile(before, directory, unavailable);

      expect(unavailable.issue).toBe("unsupported");
      expect(local.changed).toBe(false);

      const reread: ReviewSnapshot = {
        ...before,
        sections: before.sections.map((section) => ({
          ...section,
          previousVersion: patch.version,
        })),
      };

      expect(showReviewFile(reread, directory, unavailable).changed).toBe(true);

      const stale: ReviewBody = await readReviewFile(repo, source, file, signal);

      expect(stale.issue).toBe("changed");
      expect(showReviewFile(local, file, stale).changed).toBe(true);
    },
  );
});

test("a renamed file opens its old name at the selected parent and its new name at the commit", () => {
  const target = { side: "commit" as const, commitOid: proposed, parentOid: previousHead };
  const rename = { status: "R", path: "new.ts", oldPath: "old.ts" };

  expect(revisionAt(target, rename, "old")).toEqual({ path: "old.ts", commitOid: previousHead });
  expect(revisionAt(target, rename, "new")).toEqual({ path: "new.ts", commitOid: proposed });
  expect(revisionAt({ side: "compare", baseOid: previousHead }, rename, "new")).toBeUndefined();
});
