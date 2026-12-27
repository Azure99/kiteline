import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { asError, type GitComparison, type Repo } from "@kiteline/shared/protocol";
import { compare } from "../../agent/src/git/compare";
import { gitRepoFixture, isolateGitEnvironment } from "../../agent/test/support/git";
import { comparisonOptions, type ComparisonSelection } from "../src/git/use-comparison";
import { comparisonTarget } from "../src/git/comparison-target";
import { readLatestComparison, readReviewList } from "../src/git/review-reader";
import { reviewSnapshot } from "../src/git/review";
import { diffPage, type ReviewList } from "../src/workspace/pages";
import { ReadController, type ReadHandle, type ReadOptions } from "../src/lib/read-controller";
import { deferred } from "./connection-transport";
import { serveRpc, succeed } from "./support/rpc-http";

const target = { deviceId: "development-device", workspaceId: "application", repoId: "checkout" };
const main = { ref: "refs/heads/main" };
const release = { ref: "refs/heads/release" };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function comparisonReader(): {
  reader: ReadHandle;
  options(selection: ComparisonSelection): ReadOptions<GitComparison>;
  choices: GitComparison[];
} {
  const controller = new ReadController({
    visible: () => true,
    subscribe: () => () => {},
  });

  const resource = {};
  const choices: GitComparison[] = [];

  function options(selection: ComparisonSelection): ReadOptions<GitComparison> {
    return comparisonOptions({
      target,
      selection,
      enabled: true,
      resource,
      onChoices: (comparison) => choices.push(comparison),
    });
  }

  const reader = controller.register({ ...options({}), enabled: false });

  return { reader, options, choices };
}

test("a deleted branch returns current choices while keeping the endpoint error visible", async () => {
  const home = await isolateGitEnvironment();
  const root = await mkdtemp(join(tmpdir(), "kiteline-comparison-"));

  const repo: Repo = {
    id: target.repoId,
    path: ".",
    rootPath: root,
    gitDir: join(root, ".git"),
    commonDir: join(root, ".git"),
    linked: false,
    available: true,
  };

  const { reader, options, choices } = comparisonReader();

  try {
    const git = await gitRepoFixture(root);

    await git("commit", "--allow-empty", "-m", "initial");
    await git("branch", "release");
    await git("switch", "-c", "feature");
    const signal = new AbortController().signal;
    const selected = await compare({ repo, base: release, signal });

    expect(selected.baseRef).toBe(release.ref);
    await git("branch", "-D", "release");

    await serveRpc(
      (request, response) => {
        const requested = request.params.base;

        expect(request.method).toBe("git.compare");

        const base =
          requested &&
          typeof requested === "object" &&
          "ref" in requested &&
          typeof requested.ref === "string"
            ? { ref: requested.ref }
            : undefined;

        void compare({ repo, base, signal }).then(
          (result) => succeed(response, request, result),
          (error: unknown) =>
            response.end(
              JSON.stringify({ id: request.id, outcome: "failed", error: asError(error) }),
            ),
        );
      },
      async () => {
        reader.update(options({ base: release }));
        await reader.idle();
        expect(reader.snapshot().error).toMatchObject({ code: "invalid_argument" });

        expect(choices.at(-1)?.bases).toEqual([
          { ref: "refs/heads/feature", name: "feature" },
          { ref: main.ref, name: "main" },
        ]);

        reader.update(options({ base: main }));
        await reader.idle();
        expect(reader.snapshot().error).toBeUndefined();
        expect(choices.at(-1)?.baseRef).toBe(main.ref);
      },
    );
  } finally {
    reader.detach();
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("switching both endpoints ignores late choices for the rejected branch", async () => {
  const { reader, options, choices } = comparisonReader();
  const candidatesReceived = deferred<void>();
  const finishCandidates = deferred<void>();
  const tip = { ref: "refs/remotes/origin/feature" };

  const selected: GitComparison = {
    bases: [
      { ...main, name: "main" },
      { ...tip, name: "origin/feature" },
    ],
    basesTruncated: false,
    baseRef: main.ref,
    baseOid: "a".repeat(40),
    tipOid: "b".repeat(40),
    mergeBaseOid: "c".repeat(40),
  };

  await serveRpc(
    (request, response) => {
      if (request.params.tip) {
        expect(request.params).toMatchObject({ base: main, tip });
        succeed(response, request, selected);
      } else if (request.params.base) {
        response.end(
          JSON.stringify({
            id: request.id,
            outcome: "failed",
            error: { code: "invalid_argument", message: "Missing branch" },
          }),
        );
      } else {
        candidatesReceived.resolve();

        void finishCandidates.promise.then(() =>
          succeed(response, request, { bases: [], basesTruncated: false }),
        );
      }
    },
    async () => {
      expect(choices).toEqual([]);
      reader.update(options({ base: release }));
      await candidatesReceived.promise;
      reader.update(options({ base: main, tip }));
      await reader.idle();
      finishCandidates.resolve();
      reader.detach();
      expect(choices).toEqual([selected]);
    },
  );

  const shared = comparisonTarget(selected, { mode: "merge-base", tipRef: tip.ref });

  expect(shared).toMatchObject({
    side: "compare",
    baseOid: selected.mergeBaseOid,
    originalBaseOid: selected.baseOid,
    baseRef: main.ref,
    tipOid: selected.tipOid,
    tipRef: tip.ref,
  });

  const unrelated = { ...selected, mergeBaseOid: undefined };

  expect(comparisonTarget(unrelated, { mode: "merge-base" })).toBeUndefined();

  expect(comparisonTarget(unrelated, { mode: "direct" })).toMatchObject({
    baseOid: selected.baseOid,
    tipOid: selected.tipOid,
  });

  expect(
    comparisonTarget({ bases: [], basesTruncated: false }, { mode: "direct" }),
  ).toBeUndefined();
});

test("following HEAD pins the updated tip while a worktree comparison stays live", async () => {
  const baseOid = "a".repeat(40);
  const previous = "b".repeat(40);
  const headOid = "c".repeat(40);
  const signal = new AbortController().signal;
  const source = { side: "compare" as const, baseOid, baseRef: main.ref };

  await serveRpc(
    (request, response) => {
      expect(request.method).toBe("git.compare");
      expect(request.params).toMatchObject({ base: main });
      expect(request.params.tip).toBeUndefined();

      const current: GitComparison = {
        bases: [],
        basesTruncated: false,
        baseRef: main.ref,
        baseOid,
        headOid,
      };

      succeed(response, request, current);
    },
    async () => {
      const pinned = { ...source, tipRef: "HEAD", tipOid: previous };

      expect(await readLatestComparison(target, pinned, signal)).toMatchObject({
        changed: true,
        target: { ...source, tipRef: "HEAD", tipOid: headOid },
      });

      expect((await readLatestComparison(target, source, signal)).changed).toBe(false);
    },
  );
});

test("a worktree comparison notices a new common ancestor even when the selected base stays put", async () => {
  const baseOid = "a".repeat(40);
  const originalStart = "b".repeat(40);
  const signal = new AbortController().signal;

  const source = {
    side: "compare" as const,
    mode: "merge-base" as const,
    originalBaseOid: baseOid,
    baseOid: originalStart,
    mergeBaseOid: originalStart,
  };

  await serveRpc(
    (request, response) => {
      expect(request.params.base).toEqual({ oid: baseOid });

      const current: GitComparison = {
        bases: [],
        basesTruncated: false,
        baseOid,
        mergeBaseOid: baseOid,
      };

      succeed(response, request, current);
    },
    async () => {
      expect(await readLatestComparison(target, source, signal)).toMatchObject({
        changed: true,
        target: { originalBaseOid: baseOid, baseOid, mergeBaseOid: baseOid },
      });
    },
  );
});

test("updating a direct worktree comparison refreshes the ancestor for a later mode switch", async () => {
  const baseOid: string = "a".repeat(40);
  const oldAncestor: string = "b".repeat(40);
  const signal: AbortSignal = new AbortController().signal;

  const page = diffPage(target.repoId, {
    side: "compare",
    mode: "direct",
    baseOid,
    mergeBaseOid: oldAncestor,
  });

  page.review = reviewSnapshot({ files: [], totalCount: 0, listToken: "before" });

  await serveRpc(
    (request, response) => {
      if (request.method === "git.compare") {
        succeed(response, request, {
          bases: [],
          basesTruncated: false,
          baseOid,
          mergeBaseOid: baseOid,
        });
      } else {
        succeed(response, request, { files: [], totalCount: 0, listToken: "settled" });
      }
    },
    async () => {
      const update: ReviewList = await readReviewList(target, page, signal);

      expect(update).toMatchObject({ target: { mode: "direct", baseOid, mergeBaseOid: baseOid } });
    },
  );
});
