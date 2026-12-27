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

    if (changeUnavailable(error)) {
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

  return { ...page, target, review, position, update: undefined };
}

type ReviewReadResult =
  | { next: ReviewList }
  | { target: DiffTarget; review: ReviewSnapshot }
  | { error: unknown };

export interface ReviewReadOptions {
  repo: GitTarget;
  page: DiffPage;
  active: boolean;
  visible: { first: number; last: number };
  onReplace: ReplaceReview;
}

export function reviewReadOptions({
  repo,
  page,
  active,
  visible,
  onReplace,
}: ReviewReadOptions): ReadOptions<ReviewReadResult> {
  const pending: ReviewUpdate | undefined =
    page.update?.status === "pending" ? page.update : undefined;

  const initial: boolean = !page.review && !page.update;
  const next: ReviewList | undefined = pending?.next;
  const requestedFile: DiffLocation | undefined = pending?.requestedFile;
  const reading: ReviewSection[] = [];

  if (next && page.review) {
    for (const section of page.review.sections.slice(visible.first, visible.last + 1)) {
      if (section.shown) {
        reading.push(section);
      }
    }
  }

  return {
    enabled: active && (initial || !!pending),
    // Scrolling can change which bodies need protection, never which list to read.
    dependencies: [page.target, page.update, ...reading],
    async read({ signal }): Promise<ReviewReadResult> {
      try {
        const { target, list }: ReviewList = next ?? (await readReviewList(repo, page, signal));

        if (!next && page.review && !requestedFile) {
          return { next: { target, list } };
        }

        let review: ReviewSnapshot = reviewSnapshot(list);

        const bodies: ({ file: GitDiffFile; body: ReviewBody } | undefined)[] = await Promise.all(
          reading.map(async ({ file }) => {
            const location: DiffLocation | undefined = fileLocation(file);

            const section: ReviewSection | undefined =
              location && review.sections[reviewFileIndex(review.sections, location)];

            if (section) {
              const body: ReviewBody = await readReviewFile(
                repo,
                diffSource(target),
                section.file,
                signal,
              );

              return { file: section.file, body };
            }
          }),
        );

        for (const loaded of bodies) {
          if (loaded) {
            review = showReviewFile(review, loaded.file, loaded.body);
          }
        }

        return { target, review };
      } catch (error) {
        signal.throwIfAborted();

        if (initial) {
          throw error;
        }

        return { error };
      }
    },
    receive(result: ReviewReadResult): void {
      onReplace(page.id, (current) => {
        if (current.update !== page.update || current.review?.list !== page.review?.list) {
          return current;
        }

        if ("error" in result) {
          return { ...current, update: { status: "failed", requestedFile, error: result.error } };
        }

        if ("next" in result) {
          return { ...current, update: { status: "pending", next: result.next } };
        }

        return replaceReviewList(current, result.target, result.review, requestedFile);
      });
    },
  };
}
