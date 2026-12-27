import { useCallback, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import type { Repo } from "@kiteline/shared/protocol";
import { useDrafts, type DraftStore, type Draft } from "../files/drafts";
import { requestCloseDraft } from "../files/close-draft";
import { clearFileNavigationHistory, showDraft } from "../files/navigation";
import {
  currentPath,
  navigateWorkspace,
  updateWorkspaceQuery,
  useRoute,
  type NavigationOptions,
} from "../lib/navigation";

import {
  clearReviewQuery,
  closePage,
  reviewQuery,
  reviewFromQuery,
  revisionPage,
  type DiffTarget,
  type DiffOpenOptions,
  type RevisionPage,
  type DiffPage,
  type ReplaceReview,
  diffPage,
  reviewPositionKey,
  filePage,
  openPage,
  requestClosePage,
  type WorkPage,
  type WorkPagesState,
} from "./pages";
import { workspaceKey, type WorkspaceRecord } from "./memory";

export function useWorkPages(
  store: DraftStore,
  memory: WorkspaceRecord,
  deviceId: string,
  workspaceId: string,
): {
  activePage: WorkPage | undefined;
  draftFor: (page: WorkPage) => Draft | undefined;
  select: (page: WorkPage, options?: NavigationOptions) => void;
  close: (page: WorkPage) => void;
  openDiff(repo: Repo, diff: DiffTarget, options?: DiffOpenOptions): void;
  replaceReview: ReplaceReview;
  openRevision(repo: Repo, revision: { commitOid: string; path: string; line?: number }): void;
  resolvePath: (pageId: string, from: string, to: string) => void;
  closingComment: WorkPage | undefined;
  cancelCommentClose(): void;
  discardCommentAndClose(): void;
  items: WorkPage[];
  active?: string;
} {
  const target = { deviceId, workspaceId };
  const key = workspaceKey(target);
  const route = useRoute();
  const drafts = useDrafts(store);
  const [state, setState] = useState<WorkPagesState>(() => memory.pages ?? { items: [] });
  const path = currentPath();
  const previousPath = useRef<string>(undefined);

  const draftFor = (page: WorkPage) =>
    page.kind === "file"
      ? drafts.find(
          (draft) =>
            draft.deviceId === deviceId &&
            draft.workspaceId === workspaceId &&
            (page.draftId ? draft.id === page.draftId : !!page.path && draft.path === page.path),
        )
      : undefined;

  function navigateTo(page?: WorkPage, options: NavigationOptions = {}) {
    if (options.replace && options.intent !== "view") {
      clearFileNavigationHistory();
    }

    if (page?.kind === "file") {
      const draft = draftFor(page);

      if (draft) {
        showDraft(draft, options);
      } else {
        navigateWorkspace(
          target,
          "files",
          { file: page.path, draft: undefined, search: undefined },
          options,
        );
      }
    } else if (page) {
      navigateWorkspace(target, "git", reviewQuery(page), options);
    } else {
      updateWorkspaceQuery(
        target,
        { ...clearReviewQuery, file: undefined, draft: undefined },
        { replace: true, intent: "open" },
      );
    }
  }

  function reconcileDraftIdentities() {
    let next = state;

    for (const page of state.items) {
      if (page.kind !== "file") {
        continue;
      }

      const draft = draftFor(page);

      if (page.draftId && !draft) {
        next = closePage(next, page.id);
      } else if (draft) {
        if (page.draftId !== draft.id || page.path !== draft.path) {
          next = {
            ...next,
            items: next.items.map((item) =>
              item.id === page.id ? { ...page, draftId: draft.id, path: draft.path } : item,
            ),
          };
        }
      }
    }

    return next;
  }

  function rememberPosition(page: WorkPage): void {
    if (page.kind === "file") {
      return;
    }

    if (!page.position || (page.kind === "diff" && !page.position.file)) {
      memory.reviewPositions?.delete(reviewPositionKey(page));

      return;
    }

    memory.reviewPositions ??= new Map();
    memory.reviewPositions.set(reviewPositionKey(page), page.position);
  }

  const consumeWorkspacePages = useEffectEvent(() => {
    let next = reconcileDraftIdentities();
    let selectedByRoute = false;

    if (path !== previousPath.current) {
      previousPath.current = path;
      const historical = history.state?.workPage;
      const review = route.tool === "git" ? reviewFromQuery(route.query) : undefined;

      if (route.tool === "files" && (route.query.file || route.query.draft)) {
        selectedByRoute = true;
        const draft = store.find({ ...target, path: route.query.file ?? "" }, route.query.draft);
        let draftId = draft?.id;

        if (draftId === undefined && !route.query.file) {
          draftId = route.query.draft;
        }

        next = openPage(next, filePage(draft?.path ?? route.query.file ?? "", draftId));
      } else if (review) {
        selectedByRoute = true;

        next = openPage(next, review, {
          initialPosition: memory.reviewPositions?.get(reviewPositionKey(review)),
        });
      } else if (
        historical?.workspace === key &&
        next.items.some((page) => page.id === historical.id)
      ) {
        selectedByRoute = true;
        next = { ...next, active: historical.id };
      }
    }

    if (!selectedByRoute && next.active !== state.active) {
      navigateTo(
        next.items.find((page) => page.id === next.active),
        { replace: true },
      );
    }

    const previousPage = memory.pages?.items.find((item) => item.id === next.active);
    const currentPage = next.items.find((item) => item.id === next.active);

    if (
      !selectedByRoute &&
      route.tool === "git" &&
      previousPage?.kind === "diff" &&
      currentPage?.kind === "diff" &&
      previousPage.target !== currentPage.target
    ) {
      navigateTo(currentPage, { replace: true, intent: "view" });
    }

    if (next !== state) {
      setState(next);
    }

    for (const previous of memory.pages?.items ?? []) {
      if (!next.items.some((item) => item.id === previous.id)) {
        rememberPosition(previous);
      }
    }

    memory.pages = next;
    const recorded = history.state?.workPage;

    if (recorded?.workspace !== key || recorded.id !== next.active) {
      history.replaceState({ ...history.state, workPage: { workspace: key, id: next.active } }, "");
    }
  });

  useLayoutEffect(() => {
    consumeWorkspacePages();
  }, [state, drafts, path]);

  function select(page: WorkPage, options: NavigationOptions = {}) {
    setState({ ...state, active: page.id });
    navigateTo(page, options);
  }

  function close(page: WorkPage): void {
    const draft = draftFor(page);

    if (draft) {
      requestCloseDraft(store, draft);

      return;
    }

    applyPageClose(requestClosePage(state, page.id));
  }

  function applyPageClose(next: WorkPagesState): void {
    setState(next);
    if (state.active !== next.active) {
      navigateTo(
        next.items.find((item) => item.id === next.active),
        { replace: true },
      );
    }
  }

  function showReview(page: DiffPage | RevisionPage, options: DiffOpenOptions): void {
    setState((current) => openPage(current, page, options));
    navigateTo(page);
  }

  function openDiff(repo: Repo, diff: DiffTarget, options: DiffOpenOptions = {}): void {
    showReview({ ...diffPage(repo.id, diff), repoPath: repo.path }, options);
  }

  const replaceReview: ReplaceReview = useCallback((id, change) => {
    setState((previous) => {
      const page = previous.items.find((item) => item.id === id);

      if (page?.kind !== "diff") {
        return previous;
      }

      const next = change(page);

      if (next === page) {
        return previous;
      }

      return { ...previous, items: previous.items.map((item) => (item === page ? next : item)) };
    });
  }, []);

  function openRevision(
    repo: Repo,
    revision: { commitOid: string; path: string; line?: number },
  ): void {
    const page = revisionPage(repo.id, revision.commitOid, revision.path);

    if (revision.line !== undefined) {
      page.position = { line: revision.line, offset: 0 };
    }

    showReview({ ...page, repoPath: repo.path }, {});
  }

  function resolvePath(pageId: string, from: string, to: string) {
    setState((old) => ({
      ...old,
      items: old.items.map((item) =>
        item.kind === "file" && item.id === pageId && item.path === from
          ? { ...item, path: to }
          : item,
      ),
    }));
  }

  return {
    ...state,
    activePage: state.items.find((item) => item.id === state.active),
    draftFor,
    select,
    close,
    openDiff,
    replaceReview,
    openRevision,
    resolvePath,
    closingComment: state.items.find((page) => page.id === state.closingComment),
    cancelCommentClose(): void {
      setState({ ...state, closingComment: undefined });
    },
    discardCommentAndClose(): void {
      if (state.closingComment) {
        applyPageClose(closePage(state, state.closingComment));
      }
    },
  };
}
