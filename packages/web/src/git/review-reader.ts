import type {
  Commit,
  GitDiff,
  GitDiffFile,
  GitDiffFiles,
  GitDiffSource,
} from "@kiteline/shared/protocol";
import { ApiError, rpc } from "../lib/api";
import type {
  DiffLocation,
  DiffPage,
  DiffTarget,
  ReadingPosition,
  ReplaceReview,
  ReviewList,
  ReviewUpdate,
} from "../workspace/pages";
import type { ReadOptions } from "../lib/read-controller";
import type { GitTarget } from "./actions";
import { comparisonTarget } from "./comparison-target";
import {
  diffSource,
  fileLocation,
  isLiveDiff,
  locateAfterUpdate,
  reviewFileIndex,
  reviewSnapshot,
  sameReviewFile,
  showReviewFile,
  type ReviewBody,
  type ReviewPatch,
  type ReviewSection,
  type ReviewSnapshot,
} from "./review";

export async function readDiffFiles(
  target: GitTarget,
  source: GitDiffSource,
  signal: AbortSignal,
): Promise<GitDiffFiles> {
  try {
    return await readPages(target, source, signal);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "conflict") {
      throw error;
    }

    // Restart the list when the next offset belongs to a different tree.
    return readPages(target, source, signal);
  }
}

async function readPages(
  target: GitTarget,
  source: GitDiffSource,
  signal: AbortSignal,
): Promise<GitDiffFiles> {
  const { deviceId, workspaceId, repoId } = target;
  const params = { workspaceId, repoId, ...source };
  let list = await rpc(deviceId, "git.diffFiles", params, signal);

  while (list.nextOffset !== undefined) {
    const next = await rpc(
      deviceId,
      "git.diffFiles",
      {
        ...params,
        offset: list.nextOffset,
        expectedListToken: list.listToken,
      },
      signal,
    );

    list = { ...next, files: list.files.concat(next.files) };
  }

  return list;
}

async function readCommit(
  target: GitTarget,
  commitOid: string,
  signal: AbortSignal,
): Promise<Commit> {
  const { deviceId, workspaceId, repoId } = target;

  const history = await rpc(
    deviceId,
    "git.history",
    { workspaceId, repoId, anchorOid: commitOid },
    signal,
  );

  const commit = history.commits.find((entry) => entry.oid === commitOid);

  if (!commit) {
    throw new Error("The requested commit is missing from its history.");
  }

  return commit;
}

export async function readLatestComparison(
  repo: GitTarget,
  target: Extract<DiffTarget, { side: "compare" }>,
  signal: AbortSignal,
): Promise<{ target: DiffTarget; changed: boolean }> {
  const { deviceId, workspaceId, repoId } = repo;
  const followHead = target.tipRef === "HEAD";
  const pinnedTip = target.tipOid ? { oid: target.tipOid } : undefined;
  const tip = target.tipRef ? { ref: target.tipRef } : pinnedTip;
  const originalBaseOid = target.originalBaseOid ?? target.baseOid;

  const resolved = await rpc(
    deviceId,
    "git.compare",
    {
      workspaceId,
      repoId,
      base: target.baseRef ? { ref: target.baseRef } : { oid: originalBaseOid },
      tip: followHead ? undefined : tip,
    },
    signal,
  );

  if (followHead) {
    if (!resolved.headOid) {
      throw new Error("HEAD no longer points to a commit.");
    }

    resolved.tipOid = resolved.headOid;
  }

  const mode = target.mode ?? "direct";
  const updated = comparisonTarget(resolved, { mode, tipRef: target.tipRef });

  if (!updated) {
    throw new Error("The selected comparison no longer has a common ancestor.");
  }

  const sameBase: boolean = resolved.baseOid === originalBaseOid;
  const sameStart: boolean = mode === "direct" || resolved.mergeBaseOid === target.baseOid;

  return {
    target: updated,
    changed: !sameBase || !sameStart || resolved.tipOid !== target.tipOid,
  };
}

export function followsComparison(target: DiffTarget): boolean {
  if (target.side !== "compare") {
    return false;
  }

  return !!target.baseRef || !!target.tipRef || (!target.tipOid && target.mode === "merge-base");
}

export async function readReviewFile(
  repo: GitTarget,
  source: GitDiffSource,
  file: GitDiffFile,
  signal: AbortSignal,
  unavailable: "show" | "fail" = "show",
): Promise<ReviewBody> {
  const { deviceId, workspaceId, repoId } = repo;
  const { path, oldPath, status } = file;

  if (path === undefined) {
    throw new Error("Missing Git path");
  }

  try {
    const shown: GitDiff = await rpc(
      deviceId,
      "git.diff",
      { workspaceId, repoId, ...source, path, oldPath, status },
      signal,
    );

    return { shown };
  } catch (error) {
    if (error instanceof ApiError && error.code === "unsupported") {
      return { issue: "unsupported" };
    }

    if (unavailable === "show" && changeUnavailable(error)) {
      return { issue: "changed" };
    }

    throw error;
  }
}

function changeUnavailable(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.code !== "conflict") {
    return false;
  }

  const { details } = error;

  if (!details || typeof details !== "object" || !("reason" in details)) {
    return false;
  }

  return details.reason === "change_unavailable";
}

export async function checkReview(
  repo: GitTarget,
  target: DiffTarget,
  review: ReviewSnapshot,
  signal: AbortSignal,
): Promise<boolean> {
  if (target.side === "compare" && followsComparison(target)) {
    const latest = await readLatestComparison(repo, target, signal);

    if (latest.changed) {
      return true;
    }
  }

  if (!isLiveDiff(target)) {
    return false;
  }

  const source: GitDiffSource = diffSource(target);
  const { deviceId, workspaceId, repoId } = repo;

  // The token on page one covers the entire list, but not the working file contents.
  const list: GitDiffFiles = await rpc(
    deviceId,
    "git.diffFiles",
    { workspaceId, repoId, ...source },
    signal,
  );

  if (list.listToken !== review.list.listToken) {
    return true;
  }

  if (source.side === "staged") {
    return false;
  }

  for (const { file, shown } of review.sections) {
    if (!shown) {
      continue;
    }

    const current: ReviewBody = await readReviewFile(repo, source, file, signal);

    if (current.shown?.version !== shown.version) {
      return true;
    }
  }

  return false;
}

export async function readReviewList(
  repo: GitTarget,
  page: DiffPage,
  signal: AbortSignal,
): Promise<ReviewList> {
  let target: DiffTarget = page.target;

  if (target.side === "commit" && !target.commit) {
    const commit: Commit = await readCommit(repo, target.commitOid, signal);

    target = { ...target, commit, parentOid: target.parentOid ?? commit.parents[0] };
  } else if (page.review && target.side === "compare") {
    // Even a direct worktree diff needs the current ancestor for switching modes.
    if (!target.tipOid || followsComparison(target)) {
      const latest = await readLatestComparison(repo, target, signal);

      target = latest.target;
    }
  }

  const list: GitDiffFiles = await readDiffFiles(repo, diffSource(target), signal);

  return { target, list };
}

function replaceReviewList(
  page: DiffPage,
  target: DiffTarget,
  review: ReviewSnapshot,
  requestedFile?: DiffLocation,
): DiffPage {
  let position: ReadingPosition = page.position;

  if (requestedFile) {
    const selected: ReviewSection | undefined =
      review.sections[reviewFileIndex(review.sections, requestedFile)];

    if (!selected) {
      const previous: DiffPage = page.review ? page : { ...page, target, review };

      return { ...previous, update: { status: "missing" } };
    }

    position = { file: fileLocation(selected.file), offset: 0 };
  } else if (page.review && position.file) {
    const anchor: ReviewSection | undefined = locateAfterUpdate(page.review, review, position.file);

    if (anchor) {
      const offset: number = sameReviewFile(anchor.file, position.file) ? position.offset : 0;

      position = { file: fileLocation(anchor.file), offset };
    } else {
      position = { offset: 0 };
    }
  }

  if (!review.sections.length && page.review?.sections.length) {
    review = { ...review, becameEmpty: true };
  }

  const update: ReviewUpdate | undefined =
    page.update?.status === "missing" ? page.update : undefined;

  return { ...page, target, review, position, update };
}

type ReviewReadResult =
  | { changed: boolean }
  | { next: ReviewList }
  | { target: DiffTarget; review: ReviewSnapshot }
  | { error: unknown };

export interface ReviewReadOptions {
  repo: GitTarget;
  page: DiffPage;
  active: boolean;
  visible: { first: number; last: number };
  onReplace: ReplaceReview;
  prepare?(patch: ReviewPatch, signal: AbortSignal): Promise<ReviewPatch>;
  observe?(): Pick<ReviewReadOptions, "visible" | "prepare"> & { following: boolean };
}

interface LoadedChange {
  file: GitDiffFile;
  body: ReviewBody;
  changed: boolean;
}

function requestedUpdate(page: DiffPage): ReviewUpdate | undefined {
  // Dismissing a missing-file notice does not supersede an in-flight check.
  return page.update?.status === "missing" ? undefined : page.update;
}

export function sameReviewRequest(request: DiffPage, current: DiffPage): boolean {
  return (
    requestedUpdate(request) === requestedUpdate(current) &&
    request.review?.list === current.review?.list
  );
}

export function reviewReadOptions(options: ReviewReadOptions): ReadOptions<ReviewReadResult> {
  const { repo, page, active, visible, onReplace, prepare, observe } = options;

  const update = requestedUpdate(page);
  const pending = update?.status === "pending" ? update : undefined;
  const initial: boolean = !page.review && !page.update;
  const next: ReviewList | undefined = pending?.next;
  const requestedFile: DiffLocation | undefined = pending?.requestedFile;
  let sectionsToRefresh: ReviewSection[] = [];

  if ((next || observe) && page.review) {
    const sections: ReviewSection[] = page.review.sections.slice(visible.first, visible.last + 1);

    sectionsToRefresh = sections.filter(
      (section) => section.shown || (observe && section.issue === "changed"),
    );
  }

  async function readVisibleChanges(
    { target, list }: ReviewList,
    signal: AbortSignal,
  ): Promise<ReviewReadResult> {
    const previous: ReviewSnapshot | undefined = observe ? page.review : undefined;
    let changed: boolean = !!previous?.changed || list.listToken !== previous?.list.listToken;

    if (!changed && target.side === "staged") {
      return { changed: false };
    }

    const source: GitDiffSource = diffSource(target);
    let review: ReviewSnapshot = reviewSnapshot(list);

    async function readBody({ file, shown }: ReviewSection): Promise<LoadedChange | undefined> {
      const location: DiffLocation | undefined = fileLocation(file);

      const section: ReviewSection | undefined =
        location && review.sections[reviewFileIndex(review.sections, location)];

      if (!section) {
        return;
      }

      const body: ReviewBody = await readReviewFile(repo, source, section.file, signal, "fail");

      // A change elsewhere must not restart or replace this file's split layout.
      if (shown && shown.version === body.shown?.version) {
        return { file: section.file, body: { shown }, changed: false };
      }

      if (body.shown && prepare) {
        const prepared: ReviewPatch = await prepare(body.shown, signal);

        return { file: section.file, body: { shown: prepared }, changed: true };
      }

      return { file: section.file, body, changed: !!shown || !!body.shown };
    }

    // The version check already reads the patch. Apply that same result if still following.
    for (const loaded of await Promise.all(sectionsToRefresh.map(readBody))) {
      if (loaded) {
        changed ||= loaded.changed;
        review = showReviewFile(review, loaded.file, loaded.body);
      }
    }

    if (!changed) {
      return { changed: false };
    }

    return { target, review };
  }

  // Only an explicit update restarts when its visible set changes.
  const manualInputs: ReadOptions["dependencies"] = next ? [prepare, ...sectionsToRefresh] : [];

  return {
    enabled: active && (initial || !!pending || !!observe),
    dependencies: [page.target, update, !!observe, ...manualInputs],
    async read({ signal }): Promise<ReviewReadResult> {
      if (observe && page.review && !observe().following) {
        return { changed: await checkReview(repo, page.target, page.review, signal) };
      }

      try {
        const list: ReviewList = next ?? (await readReviewList(repo, page, signal));

        if (pending && !next && page.review && !requestedFile) {
          return { next: list };
        }

        return await readVisibleChanges(list, signal);
      } catch (error) {
        signal.throwIfAborted();

        if (!pending) {
          throw error;
        }

        return { error };
      }
    },
    receive(result: ReviewReadResult): void {
      if ("changed" in result && !result.changed) {
        return;
      }

      const latest = observe?.();

      onReplace(page.id, (current) => {
        if (!sameReviewRequest(page, current)) {
          return current;
        }

        if ("error" in result) {
          return { ...current, update: { status: "failed", requestedFile, error: result.error } };
        }

        if ("next" in result) {
          return { ...current, update: { status: "pending", next: result.next } };
        }

        // A body can arrive or the view can change while the new rows are being prepared.
        let holdPage: boolean = false;

        if (latest && current.review) {
          const { first, last } = latest.visible;
          const visibleNow: ReviewSection[] = current.review.sections.slice(first, last + 1);

          const incomplete: boolean = visibleNow.some(
            (section) => section.shown && !sectionsToRefresh.includes(section),
          );

          const layoutChanged: boolean = latest.prepare !== prepare;

          holdPage = !latest.following || !!current.comment || layoutChanged || incomplete;
        }

        if ("changed" in result || holdPage) {
          if (!current.review || current.review.changed) {
            return current;
          }

          return { ...current, review: { ...current.review, changed: true } };
        }

        return replaceReviewList(current, result.target, result.review, requestedFile);
      });
    },
  };
}
