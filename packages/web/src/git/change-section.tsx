import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, Circle, Undo2 } from "lucide-react";
import {
  isGitChangeOnSide,
  type DiscardScope,
  type GitChangeSide,
  type GitEntry,
  type GitStatus,
} from "@kiteline/shared/protocol";
import { IconButton } from "../components/icon-button";
import { useRevisionGuard } from "../lib/activation";
import { discardable, indexActionIcon, RowActions, stageable } from "./change-actions";
import { indexChanges, selectionOf, type ChangeSelection } from "./selection";
import type { DiffTarget } from "./diff-view";
import { GitFilePath } from "./view-header";
import { useGitStatusLabel } from "./status-label";

function submoduleLabel(submodule: NonNullable<GitEntry["submodule"]>) {
  const dirty = submodule.trackedDirty || submodule.untrackedDirty;

  if (submodule.commitChanged) {
    return dirty ? "submodulePointerDirty" : "submodulePointer";
  }

  return dirty ? "submoduleDirty" : "submodule";
}

export function ChangeSection({
  status,
  side,
  selected,
  target,
  disabled,
  onSelect,
  hasUnsavedDraft,
  onIndex,
  onDiscard,
  onFile,
  onTarget,
}: {
  status: GitStatus;
  side: GitChangeSide;
  selected: ChangeSelection[];
  target?: DiffTarget;
  disabled: boolean;
  onSelect: (entry: GitEntry, side: GitChangeSide) => void;
  hasUnsavedDraft: (path: string) => boolean;
  onIndex: (expectedChanges: Record<string, string>, method: "stage" | "unstage") => void;
  onDiscard: (paths: string[], scope: DiscardScope) => void;
  onFile: (path: string, focusContent?: boolean) => void;
  onTarget: (target: DiffTarget, focusContent?: boolean) => void;
}): ReactElement | null {
  const { t, i18n } = useTranslation();
  const statusLabel = useGitStatusLabel();

  const label = t(($) => {
    if (side === "conflict") {
      return $.git.conflicts;
    }

    return side === "staged" ? $.git.stagedChanges : $.git.worktreeChanges;
  });

  const entries = status.entries.filter((entry) => isGitChangeOnSide(entry, side));

  const chosen = entries.filter(
    (entry): entry is GitEntry & { path: string } =>
      entry.path !== undefined &&
      selected.some((item) => item.path === entry.path && item.side === side),
  );

  const changes = indexChanges(chosen, side);
  const selectionGuard = useRevisionGuard(JSON.stringify(changes));

  if (side === "conflict" && !entries.length) {
    return null;
  }

  return (
    <div>
      <div className="flex items-center gap-2 bg-muted px-3 py-2 text-xs">
        <ChevronDown size={13} />
        {label}
        <span className="ml-auto">
          {(side === "staged" ? status.stagedCount : entries.length).toLocaleString(
            i18n.resolvedLanguage,
          )}
        </span>
        {!!chosen.length && (
          <>
            <IconButton
              {...selectionGuard}
              label={t(($) => {
                if (side === "staged") {
                  return $.git.unstageSelected;
                }

                return side === "conflict" ? $.git.resolveSelected : $.git.stageSelected;
              })}
              disabled={
                disabled || (side !== "staged" && chosen.some((entry) => !stageable(entry)))
              }
              onClick={() => onIndex(changes, side === "staged" ? "unstage" : "stage")}
            >
              {indexActionIcon(side)}
            </IconButton>
            <IconButton
              label={
                side !== "worktree"
                  ? t(($) => $.git.discardSelectedAll)
                  : t(($) => $.git.discardSelectedWorktree)
              }
              disabled={disabled || chosen.some((entry) => !discardable(entry))}
              onClick={() =>
                onDiscard(
                  chosen.map((entry) => entry.path),
                  side !== "worktree" ? "all" : "worktree",
                )
              }
            >
              <Undo2 />
            </IconButton>
          </>
        )}
      </div>
      {entries.map((entry) => {
        if (entry.path === undefined) {
          return (
            <div
              key={`invalid:${entry.pathError}`}
              className="border-b border-border px-3 py-2 text-xs break-all text-muted-foreground"
            >
              <span className="mr-2 font-mono">
                {side === "staged" ? entry.indexStatus : entry.worktreeStatus}
              </span>
              {t(($) => $.git.invalidPath, { path: entry.pathError })}
            </div>
          );
        }

        const description = entry.submodule
          ? t(($) => $.git[submoduleLabel(entry.submodule!)])
          : undefined;

        const code = side === "staged" ? entry.indexStatus : entry.worktreeStatus;
        const stateLabel = entry.conflict ? t(($) => $.git.conflicts) : statusLabel(code);
        const missing = entry.types.worktree === "absent";
        const unsaved = hasUnsavedDraft(entry.path);

        const button = (
          <button
            title={description ? undefined : entry.path}
            aria-label={[
              entry.path,
              label,
              stateLabel,
              description,
              missing && t(($) => $.git.missingWorktreeVersion),
              unsaved && t(($) => $.git.unsavedDraft),
            ]
              .filter(Boolean)
              .join(" · ")}
            disabled={side === "conflict" && missing}
            onClick={() =>
              side === "conflict"
                ? onFile(entry.path)
                : onTarget({ path: entry.path, side: side === "staged" ? "staged" : "worktree" })
            }
            onKeyDown={(event) => {
              if (
                event.key !== "Enter" ||
                event.ctrlKey ||
                event.altKey ||
                event.metaKey ||
                event.shiftKey
              ) {
                return;
              }

              event.preventDefault();
              if (side === "conflict") {
                onFile(entry.path!, true);
              } else {
                onTarget(
                  { path: entry.path!, side: side === "staged" ? "staged" : "worktree" },
                  true,
                );
              }
            }}
            className="flex min-h-8 min-w-0 flex-1 items-center gap-2 text-left text-sm max-desk:min-h-11"
          >
            <GitFilePath path={entry.path} stacked title={description ? "" : entry.path} />
            {unsaved && (
              <span
                className="shrink-0"
                aria-label={t(($) => $.git.unsavedDraft)}
                title={t(($) => $.git.unsavedDraft)}
              >
                <Circle size={7} fill="currentColor" />
              </span>
            )}
          </button>
        );

        return (
          <div
            key={selectionOf(entry, side).signature}
            className={`group flex min-h-8 items-center gap-1 border-b border-border px-2 max-desk:min-h-11 ${target?.path === entry.path && (target.side === side || side === "conflict") ? "bg-primary-soft" : ""}`}
          >
            <label className="flex min-h-8 items-center justify-center max-desk:min-h-11 max-desk:min-w-11">
              <input
                type="checkbox"
                aria-label={t(($) => $.git.selectNamed, { area: label, path: entry.path })}
                checked={selected.some((item) => item.side === side && item.path === entry.path)}
                onChange={() => onSelect(entry, side)}
              />
            </label>
            <span
              className={`w-3 shrink-0 font-mono text-xs ${side === "staged" ? "text-success" : "text-warning"}`}
              title={stateLabel}
              aria-label={stateLabel}
            >
              {side === "staged" ? entry.indexStatus : entry.worktreeStatus}
            </span>
            <RowActions
              button={button}
              entry={entry}
              description={description}
              side={side}
              disabled={disabled}
              onIndex={onIndex}
              onDiscard={onDiscard}
              onFile={() => onFile(entry.path)}
            />
          </div>
        );
      })}
      {!status.totalCount && side === "worktree" && (
        <p className="px-8 py-3 text-xs text-muted-foreground">{t(($) => $.git.noChanges)}</p>
      )}
    </div>
  );
}
