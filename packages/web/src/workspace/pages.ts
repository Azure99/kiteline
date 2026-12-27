import type { Commit, GitDiffFile, GitDiffFiles, GitDiffSource } from "@kiteline/shared/protocol";
import { reviewQueryKeys, type WorkspaceQuery } from "@kiteline/shared/protocol/navigation";
import type { EditingDiffComment } from "../git/diff-comment";
import { reviewFileIndex, type ReviewSnapshot } from "../git/review";
import { newId } from "../lib/id";
import type { TextDraft } from "../lib/text-draft";

export type FilePage = { kind: "file"; id: string; path: string; draftId?: string };

export type DiffTarget = GitDiffSource & {
  commit?: Commit;
  baseRef?: string;
  tipRef?: string;
  originalBaseOid?: string;
  mergeBaseOid?: string;
  mode?: "direct" | "merge-base";
};

export interface DiffLocation {
  path: string;
  status: string;
}

export interface DiffOpenOptions {
  file?: DiffLocation;
  newTab?: boolean;
  focusContent?: boolean;
}

export interface ActiveDiff {
  repoId: string;
  target: DiffTarget;
  file?: DiffLocation;
  files?: GitDiffFile[];
}

export interface ReadingPosition {
  file?: DiffLocation;
  offset: number;
  left?: number;
  line?: number;
}

interface ReviewPage {
  id: string;
  repoId: string;
  repoPath?: string;
}

export interface DiffPage extends ReviewPage {
  kind: "diff";
  position: ReadingPosition;
  comment?: EditingDiffComment;
  target: DiffTarget;
  review?: ReviewSnapshot;
  update?: ReviewUpdate;
}

export type ReplaceReview = (id: string, change: (page: DiffPage) => DiffPage) => void;

export interface ReviewList {
  target: DiffTarget;
  list: GitDiffFiles;
}

export type ReviewUpdate =
  | { status: "pending"; requestedFile?: DiffLocation; next?: ReviewList }
  | { status: "failed"; requestedFile?: DiffLocation; error: unknown }
  | { status: "missing" };

export function selectReviewFile(page: DiffPage, file: DiffLocation): DiffPage {
  if (!page.review || reviewFileIndex(page.review.sections, file) < 0) {
    // Only a list requested after this click can say that the file is gone.
    return { ...page, update: { status: "pending", requestedFile: file } };
  }

  let update: ReviewUpdate | undefined = page.update;

  if (update?.status === "missing") {
    update = undefined;
  } else if (update?.requestedFile) {
    update = update.status === "pending" ? { status: "pending" } : undefined;
  }

  return { ...page, position: { file, offset: 0 }, update };
}

export interface RevisionPage extends ReviewPage {
  kind: "revision";
  position?: ReadingPosition;
  comment?: { line: number; quote: string; draft: TextDraft };
  commitOid: string;
  path: string;
}

export type WorkPage = FilePage | DiffPage | RevisionPage;

export function hasUnfinishedComment(page: WorkPage): boolean {
  return page.kind !== "file" && !!page.comment?.draft.snapshot().text;
}

export interface WorkPagesState {
  items: WorkPage[];
  active?: string;
  closingComment?: string;
}

export const clearReviewQuery: WorkspaceQuery = {};

for (const field of reviewQueryKeys) {
  clearReviewQuery[field] = undefined;
}

// A saved file keeps its identity across moves. Reopening its former path creates a new page.
export function filePage(path: string, draftId?: string): FilePage {
  return { kind: "file", id: `file:${draftId ?? newId()}`, path, draftId };
}

function diffQuery(target: DiffTarget): WorkspaceQuery {
  const review = target.side;

  if (target.side === "commit") {
    return { review, commit: target.commitOid, parent: target.parentOid };
  }

  if (target.side === "compare") {
    return {
      review,
      base: target.originalBaseOid ?? target.baseOid,
      tip: target.tipOid,
      baseRef: target.baseRef,
      tipRef: target.tipRef,
      ancestor: target.mergeBaseOid,
      mode: target.mode ?? "direct",
    };
  }

  return { review };
}

export function reviewPositionKey(page: DiffPage | RevisionPage): string {
  if (page.kind === "revision") {
    return page.id;
  }

  return JSON.stringify({ repoId: page.repoId, ...diffQuery(page.target) });
}

export function diffPage(repoId: string, target: DiffTarget): DiffPage {
  return { kind: "diff", id: newId(), repoId, target, position: { offset: 0 } };
}

export function revisionPage(repoId: string, commitOid: string, path: string): RevisionPage {
  return {
    kind: "revision",
    id: JSON.stringify({ repoId, commitOid, path }),
    repoId,
    commitOid,
    path,
  };
}

export function reviewQuery(page: DiffPage | RevisionPage): WorkspaceQuery {
  const fields =
    page.kind === "revision"
      ? { review: "revision", commit: page.commitOid, blob: page.path }
      : diffQuery(page.target);

  return { ...clearReviewQuery, ...fields, repo: page.repoId, search: undefined };
}

export function reviewFromQuery(query: WorkspaceQuery): DiffPage | RevisionPage | undefined {
  const { repo, review, commit, blob, base, ancestor, mode } = query;

  if (!repo) {
    return;
  }

  if (review === "revision" && commit && blob) {
    return revisionPage(repo, commit, blob);
  }

  let target: DiffTarget;

  if (review === "commit" && commit) {
    target = { side: review, commitOid: commit, parentOid: query.parent };
  } else if (review === "compare" && base) {
    const baseOid = mode === "merge-base" ? ancestor : base;

    if (!baseOid) {
      return;
    }

    target = {
      side: review,
      baseOid,
      tipOid: query.tip,
      originalBaseOid: base,
      mergeBaseOid: ancestor,
      baseRef: query.baseRef,
      tipRef: query.tipRef,
      mode: mode === "merge-base" ? mode : "direct",
    };
  } else if (review === "worktree" || review === "staged") {
    target = { side: review };
  } else {
    return;
  }

  return diffPage(repo, target);
}

function samePage(item: WorkPage, page: WorkPage): boolean {
  if (item.id === page.id) {
    return true;
  }

  if (item.kind === "diff" && page.kind === "diff") {
    return reviewPositionKey(item) === reviewPositionKey(page);
  }

  if (item.kind !== "file" || page.kind !== "file") {
    return false;
  }

  if (item.draftId && page.draftId) {
    return item.draftId === page.draftId;
  }

  return !!item.path && item.path === page.path;
}

export function openPage(
  state: WorkPagesState,
  page: WorkPage,
  options: DiffOpenOptions & { initialPosition?: ReadingPosition } = {},
): WorkPagesState {
  const active = state.items.find((item) => item.id === state.active);

  const currentReview = active?.kind === "diff" && samePage(active, page);
  const existing = currentReview ? active : state.items.find((item) => samePage(item, page));

  if (existing) {
    let replacement = existing;

    if (page.kind === "file") {
      replacement = { ...page, id: existing.id };
    } else if (existing.kind === "diff" && options.file) {
      replacement = selectReviewFile(existing, options.file);
    } else if (existing.kind === "revision" && page.position) {
      replacement = { ...existing, position: page.position };
    }

    return {
      ...state,
      items: state.items.map((item) => (item === existing ? replacement : item)),
      active: existing.id,
    };
  }

  if (page.kind === "diff" && options.file) {
    page = selectReviewFile(page, options.file);
  } else if (page.kind !== "file" && options.initialPosition) {
    page = { ...page, position: { ...options.initialPosition } };
  }

  if (page.kind === "diff" && !options.newTab) {
    if (active?.kind === "diff" && !hasUnfinishedComment(active)) {
      return {
        ...state,
        items: state.items.map((item) => (item === active ? page : item)),
        active: page.id,
      };
    }
  }

  return { items: [...state.items, page], active: page.id };
}

export function closePage(state: WorkPagesState, id: string): WorkPagesState {
  const index = state.items.findIndex((item) => item.id === id);

  if (index < 0) {
    return state;
  }

  const items = state.items.filter((item) => item.id !== id);

  return {
    ...state,
    items,
    active: state.active === id ? (items[index] ?? items[index - 1])?.id : state.active,
    closingComment: state.closingComment === id ? undefined : state.closingComment,
  };
}

export function requestClosePage(state: WorkPagesState, id: string): WorkPagesState {
  const page = state.items.find((item) => item.id === id);

  if (page && hasUnfinishedComment(page)) {
    return { ...state, closingComment: id };
  }

  return closePage(state, id);
}
