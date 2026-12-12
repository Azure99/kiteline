import { useDeviceDisplayStates } from "../devices/use-device-connection-status";
import { useCallback, useRef, type ReactNode, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Columns2, FilePenLine, RefreshCw, Rows2 } from "lucide-react";
import { DiffView, type DiffTarget } from "../git/diff-view";
import type { DiffComposeTargets } from "../git/diff-comment";
import type { Repo } from "@kiteline/shared/protocol";
import { FileIcon } from "../components/file-icon";
import { GitFilePath } from "../git/view-header";
import { ErrorNotice } from "../components/error-notice";
import type { useRepos } from "../git/use-repos";
import { IconButton } from "../components/icon-button";
import { useMobile } from "../lib/use-mobile";
import { showFile } from "../files/navigation";
import { childPath } from "../files/paths";
import { useDrafts, type DraftStore } from "../files/drafts";
import { hasUnsavedDraft } from "../git/drafts";
import type { GitActions } from "../git/actions";
import type { DiffPage } from "./pages";

export function DiffPageView({
  page,
  deviceId,
  workspaceId,
  actions,
  view,
  onView,
  active,
  repositories,
  store,
  onDiff,
  onChanges,
  onOpenContent,
  compose,
}: {
  page: DiffPage;
  deviceId: string;
  workspaceId: string;
  actions: GitActions;
  view: "unified" | "split";
  onView(view: "unified" | "split"): void;
  active: boolean;
  repositories: ReturnType<typeof useRepos>;
  store: DraftStore;
  onDiff(repo: Repo, target: DiffTarget): void;
  onChanges(): void;
  onOpenContent(focusContent?: boolean): void;
  compose: DiffComposeTargets;
}): ReactElement {
  const displayState = useDeviceDisplayStates();
  const { t } = useTranslation();
  const mobile = useMobile();
  const unsaved = hasUnsavedDraft(useDrafts(store), { deviceId, workspaceId }, page.repoPath, [
    page.target.path,
  ]);
  const reader = useRef<{ refresh(): Promise<void> }>(undefined);
  const setReader = useCallback((value: { refresh(): Promise<void> } | undefined) => {
    reader.current = value;
  }, []);
  const repo = repositories.repos.find((repo) => repo.id === page.repoId);
  const resource = actions.get({ deviceId, workspaceId, repoId: page.repoId });
  const nextView = view === "unified" ? "split" : "unified";
  let source: string;
  if (page.target.side === "commit") {
    source = `${page.target.commitOid.slice(0, 8)}${page.target.parentOid ? ` ← ${page.target.parentOid.slice(0, 8)}` : ""}`;
  } else if (page.target.side === "compare") {
    source = t(($) => $.git.compareBase, { base: page.target.baseName });
  } else {
    source = t(($) => (page.target.side === "staged" ? $.git.index : $.git.worktree));
  }
  let unavailableMessage: ReactNode;
  if (!active) {
    unavailableMessage = t(($) => $.common[displayState(deviceId).text]);
  } else if (repositories.error) {
    unavailableMessage = <ErrorNotice error={repositories.error} />;
  } else if (repositories.busy || !repositories.scan) {
    unavailableMessage = t(($) => $.git.discovering);
  } else if (repo) {
    unavailableMessage = t(($) => $.git.bareUnsupported);
  } else if (repositories.scanComplete) {
    unavailableMessage = t(($) => $.git.repoMissing);
  } else {
    unavailableMessage = t(($) => $.git.repoNotFoundYet);
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-1 border-b border-border px-2 text-xs">
        <div className="flex min-w-0 flex-1 basis-32 items-center gap-2 max-desk:contents">
          <span
            className="max-w-[50%] overflow-x-auto whitespace-nowrap text-muted-foreground"
            tabIndex={0}
            title={page.repoPath}
          >
            {page.repoPath === "." ? t(($) => $.git.workspaceRoot) : page.repoPath}
          </span>
          <span className="max-desk:hidden" aria-hidden="true">
            /
          </span>
          {mobile ? (
            <span
              className="order-first flex min-w-0 basis-full items-start gap-2"
              title={`${page.repoPath} / ${page.target.path}`}
            >
              <FileIcon path={page.target.path} />
              <span className="max-h-20 min-w-0 flex-1 overflow-y-auto break-all" tabIndex={0}>
                {page.target.path}
              </span>
            </span>
          ) : (
            <GitFilePath path={page.target.path} title={`${page.repoPath} / ${page.target.path}`} />
          )}
        </div>
        <span className="shrink-0 text-muted-foreground">{source}</span>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {!mobile && (
            <IconButton
              label={t(($) => $.git.cycleDiffLayout, {
                current: t(($) => $.git[view]),
                next: t(($) => $.git[nextView]),
              })}
              onClick={() => onView(nextView)}
            >
              {view === "unified" ? <Rows2 /> : <Columns2 />}
            </IconButton>
          )}
          <IconButton
            label={t(($) => $.git.openFiles)}
            onClick={() =>
              showFile({ deviceId, workspaceId, path: childPath(page.repoPath, page.target.path) })
            }
          >
            <FilePenLine />
          </IconButton>
          <IconButton
            label={t(($) => $.git.refresh)}
            disabled={!active}
            onClick={() => {
              if (!repo?.available) void repositories.discover();
              void reader.current?.refresh();
            }}
          >
            <RefreshCw />
          </IconButton>
        </div>
      </div>
      {page.target.side !== "commit" && unsaved && (
        <p className="shrink-0 border-b border-border px-3 py-2 text-xs">
          {t(($) =>
            page.target.side === "staged"
              ? $.git.draftComparisonStaged
              : $.git.draftComparisonWorktree,
          )}
        </p>
      )}
      <div className={repo?.available ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
        <DiffView
          {...{ deviceId, workspaceId }}
          onReader={setReader}
          active={active && repo?.available === true && repo.discovered}
          discovery={repositories.read}
          resource={resource}
          repoId={page.repoId}
          repoPath={page.repoPath}
          compose={compose}
          initialComment={page.comment}
          onCommentChange={(comment) => {
            page.comment = comment;
          }}
          target={page.target}
          viewType={mobile ? "unified" : view}
          initialScroll={page.scroll}
          initialLineSelection={page.lineSelection}
          onLineSelection={(selection) => {
            page.lineSelection = selection;
          }}
          onScrollPosition={(position) => {
            page.scroll = position;
          }}
          openLineLabel={unsaved ? t(($) => $.git.openDraftFromDiff) : undefined}
          onOpenLine={
            page.target.side === "worktree" || page.target.side === "compare"
              ? (line, focusContent) => {
                  onOpenContent(focusContent);
                  showFile(
                    { deviceId, workspaceId, path: childPath(page.repoPath, page.target.path) },
                    unsaved ? undefined : line,
                  );
                }
              : undefined
          }
          onOtherSide={
            page.target.side === "commit" || page.target.side === "compare" || !repo
              ? undefined
              : () =>
                  onDiff(repo, {
                    path: page.target.path,
                    side: page.target.side === "worktree" ? "staged" : "worktree",
                  })
          }
          onChanges={onChanges}
        />
      </div>
      {!repo?.available && (
        <div className="p-4 text-sm text-muted-foreground">{unavailableMessage}</div>
      )}
    </div>
  );
}
