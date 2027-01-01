import { useEffect, useRef, type CSSProperties, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { FilePenLine, FileText, MoreHorizontal } from "lucide-react";
import type { GitDiffSource, Repo } from "@kiteline/shared/protocol";
import { IconButton } from "../components/icon-button";
import { Button } from "../components/ui/button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../components/ui/menu";
import { ErrorNotice } from "../components/error-notice";
import { showFile } from "../files/navigation";
import { childPath } from "../files/paths";
import { browserConnection } from "../lib/browser-connection";
import type { GitTarget } from "./actions";
import type { DiffCommentControls } from "./diff-comment";
import { Patch, PatchLoading } from "./diff-view";
import { isLiveDiff, revisionAt, type ReviewBody, type ReviewSection } from "./review";
import { readReviewFile } from "./review-reader";
import { gitStatusColor } from "./status-label";
import { useRepoRead, type RepoReadPrerequisite } from "./use-repos";

export interface ReviewFileActions {
  restoreScrollAndRecordPosition(): void;
  openRevision(repo: Repo, location: { commitOid: string; path: string; line?: number }): void;
  openContent(focusContent?: boolean): void;
  receive(section: ReviewSection, body: ReviewBody): void;
}

function ReviewPath({ path }: { path: string }): ReactElement {
  const nameStart: number = path.lastIndexOf("/") + 1;

  return (
    <>
      {nameStart > 0 && (
        <span className="max-w-max flex-1 truncate whitespace-pre text-muted-foreground">
          {path.slice(0, nameStart)}
        </span>
      )}
      {/* Equal flex bases share a narrow header evenly until the shorter name fits. */}
      <span className="max-w-max basis-full truncate whitespace-pre font-semibold">
        {path.slice(nameStart)}
      </span>
    </>
  );
}

export function ReviewFile({
  repo,
  target,
  estimate,
  source,
  discovery,
  section,
  active,
  view,
  hover,
  unsaved,
  comments,
  actions,
}: {
  repo: Repo;
  target: GitTarget;
  estimate: number;
  source: GitDiffSource;
  discovery: RepoReadPrerequisite;
  section: ReviewSection;
  active: boolean;
  view: "unified" | "split";
  hover: boolean;
  unsaved: boolean;
  comments: DiffCommentControls;
  actions: ReviewFileActions;
}): ReactElement {
  const { t } = useTranslation();
  const fileRoot = useRef<HTMLDivElement>(null);
  const { deviceId, workspaceId, repoId } = target;
  const { file, shown, issue } = section;
  const { path } = file;

  const reader = useRepoRead(repoId, discovery, {
    enabled: active && !shown && !issue && !!path,
    dependencies: [file],
    read: ({ signal }): Promise<ReviewBody> => readReviewFile(target, source, file, signal),
    receive: (body) => actions.receive(section, body),
  });

  const watch = source.side === "worktree" || (source.side === "compare" && !source.tipOid);

  useEffect(() => {
    if (active && watch && path) {
      return browserConnection.watch({ deviceId, workspaceId, repoId, path });
    }
  }, [active, watch, path, deviceId, workspaceId, repoId]);

  if (path === undefined) {
    return <div role="alert">{t(($) => $.git.invalidPath, { path: file.pathError })}</div>;
  }

  const loading: boolean = !shown && !issue && !reader.error;
  const summary = shown?.summary ?? file;
  const displayPath = summary.oldPath ? `${summary.oldPath} → ${path}` : path;
  const revision = revisionAt(source, file, file.status === "D" ? "old" : "new");
  const worktree = { deviceId, workspaceId, path: childPath(repo.path, path) };
  const worktreeLabel = unsaved ? t(($) => $.git.openDraftFromDiff) : t(($) => $.git.openWorktree);

  function openWorktree(): void {
    showFile(worktree);
  }

  function openRevision(): void {
    if (revision) {
      actions.openRevision(repo, revision);
    }
  }

  const fileStyle: CSSProperties & { "--review-file-height": string } = {
    "--review-file-height": `${estimate}px`,
  };

  return (
    <div
      ref={fileRoot}
      className="has-[[data-review-loading]]:min-h-(--review-file-height)"
      style={fileStyle}
    >
      <header className="sticky top-0 z-20 flex h-8 items-center gap-1 border-y border-border bg-muted px-1 text-xs">
        <span className={`font-mono ${gitStatusColor(summary.status)}`}>{summary.status}</span>
        <span className="flex min-w-0 whitespace-pre" title={displayPath}>
          {summary.oldPath && (
            <>
              <ReviewPath path={summary.oldPath} />
              <span className="shrink-0"> → </span>
            </>
          )}
          <ReviewPath path={path} />
        </span>
        <span className="mr-auto flex shrink-0 gap-1 font-mono">
          {summary.additions !== undefined && (
            <span className="text-success">+{summary.additions}</span>
          )}
          {summary.deletions !== undefined && (
            <span className="text-destructive">−{summary.deletions}</span>
          )}
        </span>
        {issue !== "unsupported" &&
          (hover ? (
            <>
              {revision && (
                <IconButton
                  className="size-6"
                  label={t(($) => $.git.readRevision)}
                  onClick={openRevision}
                >
                  <FileText />
                </IconButton>
              )}
              <IconButton className="size-6" label={worktreeLabel} onClick={openWorktree}>
                <FilePenLine />
              </IconButton>
            </>
          ) : (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    size="icon"
                    className="h-8 w-11"
                    variant="ghost"
                    aria-label={displayPath}
                  />
                }
              >
                <MoreHorizontal />
              </MenuTrigger>
              <MenuContent portalClassName="review-surface">
                <p className="max-w-80 p-2 text-xs break-all">{displayPath}</p>
                {revision && (
                  <MenuItem onClick={openRevision}>{t(($) => $.git.readRevision)}</MenuItem>
                )}
                <MenuItem onClick={openWorktree}>{worktreeLabel}</MenuItem>
              </MenuContent>
            </Menu>
          ))}
      </header>
      {issue && (
        <div role="note" className="p-2 text-xs text-muted-foreground">
          {t(($) => (issue === "changed" ? $.git.changeUnavailable : $.git.changeUnsupported))}
        </div>
      )}
      {!!reader.error && !shown && !issue && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 p-2 text-xs text-destructive"
        >
          <div className="min-w-0 break-words">
            <ErrorNotice error={reader.error} />
          </div>
          <Button variant="outline" onClick={() => void reader.refresh()}>
            {t(($) => $.common.retry)}
          </Button>
        </div>
      )}
      {unsaved && isLiveDiff(source) && (
        <div role="note" className="px-2 py-1 text-xs text-muted-foreground">
          {t(($) =>
            source.side === "staged" ? $.git.draftComparisonStaged : $.git.draftComparisonWorktree,
          )}
        </div>
      )}
      {shown && (
        <Patch
          value={shown}
          viewType={view}
          committed={!isLiveDiff(source)}
          onSplitReady={actions.restoreScrollAndRecordPosition}
          fileRoot={fileRoot}
          comments={comments}
          openLineLabel={isLiveDiff(source) ? worktreeLabel : t(($) => $.git.readRevision)}
          onOpenLine={({ line, side, focusContent }) => {
            actions.openContent(focusContent);
            const fileRevision = revisionAt(source, file, side);

            if (fileRevision && !isLiveDiff(source)) {
              actions.openRevision(repo, { ...fileRevision, line });
            } else {
              showFile(worktree, unsaved ? undefined : line);
            }
          }}
        />
      )}
      {loading && <PatchLoading />}
    </div>
  );
}
