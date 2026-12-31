import { memo, useLayoutEffect, useMemo, useRef, type RefObject, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Circle } from "lucide-react";
import {
  isGitChangeOnSide,
  type GitChangeSide,
  type GitEntry,
  type GitStatus,
} from "@kiteline/shared/protocol";
import { IconButton } from "../components/icon-button";
import { useListSelection, type ListSelection } from "../components/list-selection";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "../components/ui/context-menu";
import { MenuItem } from "../components/ui/menu";
import { useRevisionGuard } from "../lib/activation";
import {
  indexActionIcon,
  RowActions,
  stageable,
  type ChangeEntry,
  type ChangeOperations,
} from "./change-actions";
import { indexChanges, selectionOf, type ChangeSelection } from "./selection";
import type { ActiveDiff, DiffLocation, DiffTarget, DiffOpenOptions } from "../workspace/pages";
import { sameReviewFile } from "./review";
import { GitFilePath, revealCurrentFile } from "./view-header";
import { gitStatusColor, useGitStatusLabel } from "./status-label";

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
  activeDiff,
  onSelect,
  onCancel,
  onStartSelection,
  selecting,
  hover,
  hasUnsavedDraft,
  onFile,
  onTarget,
  ...operations
}: ChangeOperations & {
  status: GitStatus;
  side: GitChangeSide;
  selected: ChangeSelection[];
  activeDiff?: ActiveDiff;
  onSelect(next: ChangeSelection[]): void;
  onCancel(): void;
  onStartSelection(selection: ChangeSelection[]): void;
  selecting: boolean;
  hover: boolean;
  hasUnsavedDraft(path: string): boolean;
  onFile(path: string, focusContent?: boolean): void;
  onTarget(target: DiffTarget, options?: DiffOpenOptions): void;
}): ReactElement | null {
  const { t, i18n } = useTranslation();

  const label = t(($) => {
    if (side === "conflict") {
      return $.git.conflicts;
    }

    return side === "staged" ? $.git.stagedChanges : $.git.worktreeChanges;
  });

  const entries = useMemo(
    () => status.entries.filter((entry) => isGitChangeOnSide(entry, side)),
    [status.entries, side],
  );

  const items = useMemo(
    () => entries.filter((entry): entry is ChangeEntry => entry.path !== undefined),
    [entries],
  );

  const targets = useMemo(() => {
    const paths = new Set(selected.filter((item) => item.side === side).map((item) => item.path));

    return items.filter((item) => paths.has(item.path));
  }, [items, selected, side]);

  const selection = useListSelection({
    items,
    selected: targets,
    selecting,
    onSelect: (chosen) => onSelect(chosen.map((item) => selectionOf(item, side))),
    onCancel,
  });

  const events = { selection, onFile, onTarget, onStartSelection, ...operations };
  const handlers = useRef(events);

  // Row menus can stay mounted while a new review or draft changes the command handlers.
  useLayoutEffect(() => {
    handlers.current = events;
  });

  const indexable = side === "worktree" ? items.filter(stageable) : items;
  const all = indexChanges(indexable, side);
  const guard = useRevisionGuard(JSON.stringify(all));

  if (!entries.length) {
    return null;
  }

  const reading: DiffLocation | undefined =
    activeDiff?.target.side === side ? activeDiff.file : undefined;

  const staged = side === "staged";
  const count = staged ? status.stagedCount : entries.length;
  const allLabel = staged ? t(($) => $.git.unstageAll) : t(($) => $.git.stageAll);
  const canIndexAll = side !== "conflict" && !selecting;

  const unreadableStagedPath = staged && items.length !== entries.length;
  const disabled = operations.disabled || indexable.length === 0 || unreadableStagedPath;

  function indexAll(): void {
    operations.onIndex(all, staged ? "unstage" : "stage");
  }

  return (
    <div data-select-list className={side === "conflict" ? undefined : "change-group"}>
      <div className="list-row change-heading flex items-center bg-muted px-2 text-xs text-muted-foreground">
        <ContextMenu disabled={!canIndexAll}>
          <ContextMenuTrigger
            render={
              <div
                tabIndex={canIndexAll ? 0 : undefined}
                className="flex h-full min-w-0 flex-1 items-center truncate text-left"
              />
            }
          >
            {label} {count.toLocaleString(i18n.resolvedLanguage)}
          </ContextMenuTrigger>
          <ContextMenuContent>
            <MenuItem disabled={disabled} onClick={indexAll}>
              {indexActionIcon(side)}
              {allLabel}
            </MenuItem>
          </ContextMenuContent>
        </ContextMenu>
        {canIndexAll && (
          <IconButton
            className="list-actions"
            {...guard}
            label={allLabel}
            disabled={disabled}
            onClick={indexAll}
          >
            {indexActionIcon(side)}
          </IconButton>
        )}
      </div>
      {entries.map((entry) => {
        const code = staged ? entry.indexStatus : entry.worktreeStatus;

        if (entry.path === undefined) {
          return (
            <div
              key={`invalid:${entry.pathError}`}
              className="px-3 py-2 text-xs break-all text-muted-foreground"
            >
              <span className={`mr-2 font-mono ${gitStatusColor(code, side)}`}>{code}</span>
              {t(($) => $.git.invalidPath, { path: entry.pathError })}
            </div>
          );
        }

        const chosen = targets.includes(entry);

        const current = !!reading && sameReviewFile({ path: entry.path, status: code }, reading);

        return (
          <ChangeRow
            key={entry.path}
            entry={entry}
            code={code}
            side={side}
            label={label}
            current={current}
            selected={chosen ? targets : undefined}
            unsaved={hasUnsavedDraft(entry.path)}
            disabled={operations.disabled}
            hover={hover}
            selecting={selecting}
            handlers={handlers}
          />
        );
      })}
    </div>
  );
}

interface RowHandlers extends ChangeOperations {
  selection: ListSelection<ChangeEntry>;
  onFile(path: string, focusContent?: boolean): void;
  onTarget(target: DiffTarget, options?: DiffOpenOptions): void;
  onStartSelection(selection: ChangeSelection[]): void;
}

const ChangeRow = memo(function ChangeRow({
  entry,
  code,
  side,
  label,
  current,
  selected,
  unsaved,
  disabled,
  hover,
  selecting,
  handlers,
}: {
  entry: ChangeEntry;
  code: string;
  side: GitChangeSide;
  label: string;
  current: boolean;
  selected?: ChangeEntry[];
  unsaved: boolean;
  disabled: boolean;
  hover: boolean;
  selecting: boolean;
  handlers: RefObject<RowHandlers>;
}): ReactElement {
  const { t } = useTranslation();
  const statusLabel = useGitStatusLabel();

  const { submodule } = entry;
  const description = submodule ? t(($) => $.git[submoduleLabel(submodule)]) : undefined;

  const stateLabel = entry.conflict ? t(($) => $.git.conflicts) : statusLabel(code);
  const missing = entry.types.worktree === "absent";
  const chosen = !!selected;
  const selectable: boolean = hover || selecting;
  const highlighted: boolean = selectable ? chosen : current;

  function open(method: "keyboard" | "pointer"): void {
    const focusContent = method === "keyboard";

    if (side === "conflict") {
      if (!missing) {
        handlers.current.onFile(entry.path, focusContent);
      }

      return;
    }

    handlers.current.onTarget({ side }, { file: { path: entry.path, status: code }, focusContent });
  }

  const statusCode = (
    <span
      className={`w-3 shrink-0 text-center font-mono text-xs ${gitStatusColor(code, side)}`}
      title={stateLabel}
      aria-label={stateLabel}
    >
      {code}
    </span>
  );

  const button = (
    <button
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
      data-select-path={entry.path}
      aria-pressed={selectable ? chosen : undefined}
      aria-current={current || undefined}
      onClick={(event) => handlers.current.selection.row(entry, open).onClick(event)}
      onKeyDown={(event) => handlers.current.selection.row(entry, open).onKeyDown(event)}
      className="flex h-full min-w-0 flex-1 items-center gap-1 text-left"
    >
      <GitFilePath path={entry.path} oldPath={entry.oldPath} title={description ? "" : undefined} />
      {unsaved && (
        <span
          className="shrink-0"
          aria-label={t(($) => $.git.unsavedDraft)}
          title={t(($) => $.git.unsavedDraft)}
        >
          <Circle size={7} fill="currentColor" />
        </span>
      )}
      {selecting && statusCode}
    </button>
  );

  return (
    <div
      ref={current ? revealCurrentFile : undefined}
      className={`list-row list-entry flex items-center px-2 text-xs ${highlighted ? "bg-primary-soft shadow-[inset_2px_0_var(--primary)]" : ""}`}
    >
      {selecting && (
        <label className="flex h-full w-11 shrink-0 items-center justify-center">
          <input
            type="checkbox"
            aria-label={t(($) => $.git.selectNamed, { area: label, path: entry.path })}
            checked={chosen}
            onChange={() => handlers.current.selection.toggle(entry)}
            className="size-4 accent-primary"
          />
        </label>
      )}
      <RowActions
        disabled={disabled}
        onIndex={(changes, method) => handlers.current.onIndex(changes, method)}
        onDiscard={(paths, scope) => handlers.current.onDiscard(paths, scope)}
        button={button}
        entry={entry}
        entries={selected ?? [entry]}
        description={description}
        side={side}
        hover={hover}
        selecting={selecting}
        onStartSelection={() => handlers.current.onStartSelection([selectionOf(entry, side)])}
        onFile={() => handlers.current.onFile(entry.path)}
      />
      {!selecting && statusCode}
    </div>
  );
});
