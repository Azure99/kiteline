import type { DiffLineSelection, DiffTarget } from "../git/diff-view";
import type { EditingDiffComment } from "../git/diff-comment";
import { newId } from "../lib/id";

export type FilePage = { kind: "file"; id: string; path: string; draftId?: string };
export type DiffPage = {
  kind: "diff";
  id: string;
  repoId: string;
  repoPath: string;
  target: DiffTarget;
  scroll?: { top: number; left: number };
  lineSelection?: DiffLineSelection;
  comment?: EditingDiffComment;
};
export type WorkPage = FilePage | DiffPage;
export interface WorkPagesState {
  items: WorkPage[];
  active?: string;
  closingComment?: string;
}
// A page opened by path gets an opaque identity: Save as, rename and move change its path, and
// reopening the former path must create a separate page.
export function filePage(path: string, draftId?: string): FilePage {
  return { kind: "file", id: `file:${draftId ?? newId()}`, path, draftId };
}

export const diffPageId = (repoId: string, target: DiffTarget) =>
  JSON.stringify([
    repoId,
    target.side,
    target.path,
    target.side === "commit" ? target.commitOid : null,
    target.side === "commit" ? target.parentOid : null,
    target.side === "compare" ? target.baseRef : null,
    target.side === "compare" ? !!target.untracked : null,
  ]);

export function openPage(state: WorkPagesState, page: WorkPage): WorkPagesState {
  const existing = state.items.find(
    (item) =>
      item.id === page.id ||
      (item.kind === "file" &&
        page.kind === "file" &&
        ((item.draftId && item.draftId === page.draftId) ||
          (item.path && item.path === page.path && (!item.draftId || !page.draftId)))),
  );

  if (existing) {
    const replacement =
      existing.kind === "diff" && page.kind === "diff"
        ? {
            ...page,
            target: existing.target,
            scroll: page.scroll ?? existing.scroll,
            lineSelection: page.lineSelection ?? existing.lineSelection,
            comment: existing.comment,
          }
        : page;

    return {
      ...state,
      items: state.items.map((item) =>
        item === existing ? { ...replacement, id: existing.id } : item,
      ),
      active: existing.id,
    };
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

  if (page?.kind === "diff" && page.comment?.text) {
    return { ...state, closingComment: id };
  }

  return closePage(state, id);
}
