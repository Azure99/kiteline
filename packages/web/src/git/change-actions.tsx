import { ErrorNotice } from "../components/error-notice";
import { i18n } from "../i18n";
import { useTranslation } from "react-i18next";
import { useState, type ReactElement } from "react";
import { Check, FolderOpen, Minus, MoreHorizontal, Plus, Trash2, Undo2 } from "lucide-react";
import {
  indexRenameSource,
  isUntracked,
  type DiscardScope,
  type GitChangeSide,
  type GitEntry,
  type GitReview,
} from "@kiteline/shared/protocol";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "../components/ui/context-menu";
import { Tooltip, TooltipTrigger, TooltipContent } from "../components/ui/tooltip";
import { Button } from "../components/ui/button";
import { IconButton } from "../components/icon-button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../components/ui/menu";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { rpc } from "../lib/api";
import { useRevisionGuard } from "../lib/activation";
import type { ReadOptions, ReadResource } from "../lib/read-controller";
import { cn } from "../lib/utils";
import type { DraftStore } from "../files/drafts";
import { hasUnsavedDraft } from "./drafts";
import { indexChanges, selectionOf } from "./selection";
import type { GitTarget } from "./actions";
import { GitPathDetails } from "./feedback";
import { useRepoRead, type RepoReadPrerequisite } from "./use-repos";

export function stageable(entry: GitEntry) {
  if (entry.conflict && Object.values(entry.types).includes("gitlink")) {
    return false;
  }

  if (!entry.submodule) {
    return true;
  }

  return !entry.conflict && (entry.submodule.commitChanged || entry.worktreeStatus === "D");
}

export function discardable(entry: GitEntry) {
  return !Object.values(entry.types).includes("gitlink");
}

export function indexActionIcon(side: GitChangeSide): ReactElement {
  if (side === "staged") {
    return <Minus />;
  }

  return side === "conflict" ? <Check /> : <Plus />;
}

export function RowActions({
  button,
  entry,
  description,
  side,
  disabled,
  onIndex,
  onDiscard,
  onFile,
}: {
  button: ReactElement;
  entry: GitEntry & { path: string };
  description?: string;
  side: GitChangeSide;
  disabled: boolean;
  onIndex: (expectedChanges: Record<string, string>, kind: "stage" | "unstage") => void;
  onDiscard: (paths: string[], scope: DiscardScope) => void;
  onFile: () => void;
}): ReactElement {
  const { t } = useTranslation();

  const staged = side === "staged";
  const indexGuard = useRevisionGuard(selectionOf(entry, side).signature);
  const indexDisabled = disabled || (!staged && !stageable(entry));

  const indexLabel = t(
    ($) => {
      if (staged) {
        return $.git.unstageNamed;
      }

      return side === "conflict" ? $.git.resolveNamed : $.git.stageNamed;
    },
    { path: entry.path },
  );

  const index = () => onIndex(indexChanges([entry], side), staged ? "unstage" : "stage");

  const details = (
    <>
      <p className="max-w-72 px-2 py-1 text-xs break-all text-muted-foreground">{entry.path}</p>
      {entry.oldPath && (
        <p className="max-w-72 px-2 py-1 text-xs break-all text-muted-foreground">
          {t(($) => $.git.previousPath, { path: entry.oldPath })}
        </p>
      )}
      {entry.types.worktree === "absent" && (
        <p className="max-w-72 px-2 py-1 text-xs text-muted-foreground">
          {t(($) => $.git.missingWorktreeVersion)}
        </p>
      )}
      {description && (
        <p className="max-w-72 px-2 py-1 text-xs text-muted-foreground">{description}</p>
      )}
    </>
  );

  const items = (
    <>
      <MenuItem disabled={entry.types.worktree === "absent"} onClick={onFile}>
        <FolderOpen />
        {t(($) => $.git.openFiles)}
      </MenuItem>
      {staged && indexRenameSource(entry) && (
        <MenuItem
          disabled={disabled}
          onClick={() => onIndex({ [entry.path]: entry.unstageToken! }, "unstage")}
        >
          <Minus />
          {t(($) => $.git.unstageNewPath)}
        </MenuItem>
      )}
      {side === "worktree" && (
        <MenuItem
          aria-label={t(($) => $.git.discardNamed, { path: entry.path })}
          disabled={disabled || !discardable(entry)}
          onClick={() => onDiscard([entry.path], "worktree")}
        >
          <Undo2 />
          {t(($) => $.git.discardWorktree)}
        </MenuItem>
      )}
      {!isUntracked(entry) && (
        <MenuItem
          disabled={disabled || !discardable(entry)}
          onClick={() => onDiscard([entry.path], "all")}
        >
          <Undo2 />
          {t(($) => $.git.discardAll)}
        </MenuItem>
      )}
    </>
  );

  const trigger = <ContextMenuTrigger render={button} />;

  return (
    <>
      <ContextMenu>
        {description ? (
          <Tooltip>
            <TooltipTrigger render={trigger} />
            <TooltipContent>
              <p className="break-all">{entry.path}</p>
              <p>{description}</p>
            </TooltipContent>
          </Tooltip>
        ) : (
          trigger
        )}
        <ContextMenuContent>
          {details}
          <MenuItem aria-label={indexLabel} disabled={indexDisabled} onClick={index}>
            {indexActionIcon(side)}
            {t(($) => {
              if (staged) {
                return $.git.unstage;
              }

              return side === "conflict" ? $.git.resolve : $.git.stage;
            })}
          </MenuItem>
          {items}
        </ContextMenuContent>
      </ContextMenu>
      <div className="flex shrink-0 items-center">
        <IconButton {...indexGuard} label={indexLabel} disabled={indexDisabled} onClick={index}>
          {indexActionIcon(side)}
        </IconButton>
        <Menu>
          <MenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                className="row-more"
                aria-label={t(($) => $.git.actionsNamed, { path: entry.path })}
              />
            }
          >
            <MoreHorizontal />
          </MenuTrigger>
          <MenuContent>
            {details}
            {items}
          </MenuContent>
        </Menu>
      </div>
    </>
  );
}

export function confirmDiskVersion(
  store: DraftStore,
  target: GitTarget,
  repoPath: string,
  paths: string[],
) {
  const dirty = hasUnsavedDraft(store.snapshot(), target, repoPath, paths);

  return !dirty || window.confirm(i18n.t(($) => $.git.stageDiskConfirm));
}

export function discardReviewOptions({
  enabled,
  target,
  paths,
  scope,
  resource,
  updateReview,
}: {
  enabled: boolean;
  target: GitTarget;
  paths: string[];
  scope: DiscardScope;
  resource: ReadResource;
  updateReview(select: (shown: GitReview | undefined) => GitReview): void;
}): ReadOptions<GitReview> {
  return {
    enabled,
    dependencies: [target.deviceId, target.workspaceId, target.repoId, paths, scope],
    resource,
    read: ({ signal }) =>
      rpc(
        target.deviceId,
        "git.review",
        { workspaceId: target.workspaceId, repoId: target.repoId, paths, scope },
        signal,
      ),
    receive(next) {
      // A background read must not replace the content the user agreed to discard.
      updateReview((shown) => shown ?? next);
    },
  };
}

export function DiscardDialog({
  ready,
  visible,
  discovery,
  resource,
  target,
  paths,
  scope,
  onDiscard,
  onClose,
  onLocate,
  programWarning,
}: {
  ready: boolean;
  visible: boolean;
  discovery: RepoReadPrerequisite;
  resource: ReadResource;
  target: GitTarget;
  paths: string[];
  scope: DiscardScope;
  onDiscard: (review: GitReview) => void;
  onClose: () => void;
  onLocate: (path: string) => void;
  programWarning?: string;
}): ReactElement {
  const { t } = useTranslation();

  const [review, setReview] = useState<GitReview>();

  const reading = useRepoRead(
    target.repoId,
    discovery,
    discardReviewOptions({
      enabled: ready && visible,
      target,
      paths,
      scope,
      resource,
      updateReview: setReview,
    }),
  );

  const error = reading.error;
  const currentReview = reading.valid;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {scope === "all"
              ? t(($) => $.git.discardStagedWorktree)
              : t(($) => $.git.discardWorktree)}
          </DialogTitle>
        </DialogHeader>
        <div className="scroll-area min-h-0 space-y-4 overflow-auto p-4 text-sm">
          {programWarning && <p className="break-words">{programWarning}</p>}
          {review ? (
            <DiscardSummary summary={review.summary} scope={scope} />
          ) : (
            !error && <p role="status">{t(($) => $.git.reviewing)}</p>
          )}
          {!!error && (
            <div role="alert" className="text-destructive">
              <ErrorNotice error={error} />
            </div>
          )}
          <GitPathDetails
            error={error}
            blockedHint={scope === "all" ? t(($) => $.git.discardBlockedHint) : undefined}
            renderBlocked={(path) => (
              <Button
                key={path}
                variant="ghost"
                className="h-auto max-w-full justify-start break-all whitespace-pre-wrap"
                onClick={() => {
                  onClose();
                  onLocate(path);
                }}
              >
                <FolderOpen />
                {path}
              </Button>
            )}
          />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t(($) => $.common.cancel)}
          </Button>
          <Button
            variant="destructive"
            disabled={!ready || !visible || !currentReview || !review || !!error}
            onClick={() => {
              if (review && reading.handle.snapshot().valid) {
                onDiscard(review);
                onClose();
              }
            }}
          >
            <Undo2 />
            {t(($) => $.git.discard)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function DiscardSummary({
  summary,
  scope,
}: {
  summary: GitReview["summary"];
  scope: DiscardScope;
}) {
  const { t } = useTranslation();

  return (["delete", "restore"] as const).map((action) => {
    const entries = summary.filter((entry) => entry.action === action);
    const count = entries.length;

    if (!count) {
      return null;
    }

    return (
      <section key={action} className="space-y-2">
        <h3
          className={cn(
            "flex items-center gap-2 font-medium",
            action === "delete" && "text-destructive",
          )}
        >
          {action === "delete" ? (
            <Trash2 size={16} className="shrink-0" />
          ) : (
            <Undo2 size={16} className="shrink-0 text-muted-foreground" />
          )}
          {t(
            ($) => {
              if (action === "delete") {
                return $.git.discardDeletes;
              }

              return scope === "all" ? $.git.discardRestoresHead : $.git.discardRestoresIndex;
            },
            { count },
          )}
        </h3>
        {action === "delete" && (
          <p className="text-xs text-destructive">{t(($) => $.git.discardDeleteHint)}</p>
        )}
        <ul className="space-y-1 pl-6">
          {entries.map((entry) => (
            <li key={entry.path} className="break-all whitespace-pre-wrap">
              {entry.path}
            </li>
          ))}
        </ul>
      </section>
    );
  });
}
