import { getChangeKey, type ChangeData, type FileData, type ViewType } from "react-diff-view";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, PenLine } from "lucide-react";
import { Button } from "../components/ui/button";
import { IconButton } from "../components/icon-button";
import {
  SessionListErrorSlot,
  type SessionListErrorPresentation,
} from "../devices/session-list-error";
import { childPath } from "../files/paths";
import { useComposeDrafts } from "../terminal/compose";
import { useDeviceDisplayStates } from "../devices/use-device-connection-status";
import {
  Menu,
  MenuContent,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../components/ui/menu";

export type DiffCommentSource =
  | { side: "worktree" | "staged" }
  | { side: "commit"; commitOid: string }
  | { side: "compare"; baseName: string };

export interface DiffCommentReference {
  path: string;
  change: ChangeData;
  source: DiffCommentSource;
}

export interface DiffCommentLine {
  path: string;
  change: ChangeData;
  side: "old" | "new";
}

export interface DiffComposeTargets {
  terminals: ComposeTerminal[];
  recentTerminalId?: string;
  listError?: unknown;
  sessionListErrors?: SessionListErrorPresentation;
  listLoaded: boolean;
  onOpenTerminal(): void;
  onOpenCompose(id: string): void;
}

export interface DiffCommentControls {
  selected?: DiffCommentLine;
  chooseLine(line: DiffCommentLine, element: HTMLElement, options?: { toggle: boolean }): void;
  clearSelection(options?: { returnFocus: boolean }): void;
  openComment(line: DiffCommentLine, element?: HTMLElement): void;
  updateAnchor(element: HTMLElement | undefined): void;
  widget?: { line: DiffCommentLine; content: ReactNode };
  button: ReactNode;
}

export function diffCommentLine(
  file: Pick<FileData, "oldPath" | "newPath">,
  change: ChangeData,
  side: "old" | "new",
): DiffCommentLine {
  return { path: change.type === "delete" ? file.oldPath : file.newPath, change, side };
}

export function sameDiffCommentLine(first: DiffCommentLine, second: DiffCommentLine): boolean {
  if (first.path !== second.path || first.side !== second.side) {
    return false;
  }

  if (first.change.type !== second.change.type) {
    return false;
  }

  if (getChangeKey(first.change) !== getChangeKey(second.change)) {
    return false;
  }

  return first.change.content === second.change.content;
}

export interface DiffCommentRow {
  line: DiffCommentLine;
  changeKey: string;
  cellSide: "old" | "new" | "unified";
}

export function diffCommentRows(
  file: FileData,
  paths: Pick<FileData, "oldPath" | "newPath">,
  view: ViewType,
): DiffCommentRow[] {
  const rows: DiffCommentRow[] = [];

  for (const hunk of file.hunks) {
    for (const change of hunk.changes) {
      const changeKey = getChangeKey(change);

      if (view === "unified") {
        rows.push({ line: diffCommentLine(paths, change, "new"), changeKey, cellSide: "unified" });
        continue;
      }

      if (change.type !== "insert") {
        rows.push({ line: diffCommentLine(paths, change, "old"), changeKey, cellSide: "old" });
      }

      if (change.type !== "delete") {
        rows.push({ line: diffCommentLine(paths, change, "new"), changeKey, cellSide: "new" });
      }
    }
  }

  return rows;
}

export function findDiffCommentRow(
  rows: DiffCommentRow[],
  line: DiffCommentLine | undefined,
): DiffCommentRow | undefined {
  if (!line) {
    return;
  }

  return rows.find((row) => {
    const sideIsUnique = row.cellSide === "unified" || line.change.type !== "normal";
    const requested = sideIsUnique ? { ...line, side: row.line.side } : line;

    return sameDiffCommentLine(requested, row.line);
  });
}

export function diffCommentCell(
  block: HTMLElement | null,
  row: DiffCommentRow | undefined,
): HTMLElement | undefined {
  if (!block || !row) {
    return;
  }

  const cells = Array.from(block.querySelectorAll<HTMLElement>(".diff-code[data-change-key]"));
  const matching = cells.filter((cell) => cell.dataset.changeKey === row.changeKey);

  return row.cellSide === "new" ? matching.at(-1) : matching.at(0);
}

export function diffCommentButtonTop({
  selected,
  viewport,
  nextRowTop,
  previousRowBottom,
  buttonHeight,
}: {
  selected: { top: number; bottom: number };
  viewport: { top: number; bottom: number };
  nextRowTop?: number;
  previousRowBottom?: number;
  buttonHeight: number;
}): number {
  const below = nextRowTop ?? selected.bottom;
  const above = (previousRowBottom ?? selected.top) - buttonHeight;

  if (nextRowTop !== undefined && below + buttonHeight <= viewport.bottom) {
    return below;
  }

  if (above >= viewport.top) {
    return above;
  }

  return nextRowTop !== undefined ? below : above;
}

function adjacentDiffRow(row: Element | null, direction: "previous" | "next"): Element | undefined {
  if (!row) {
    return;
  }

  let adjacent = direction === "next" ? row.nextElementSibling : row.previousElementSibling;

  if (!adjacent) {
    const group = row.parentElement;

    const adjacentGroup =
      direction === "next" ? group?.nextElementSibling : group?.previousElementSibling;

    if (!adjacentGroup) {
      return;
    }

    if (adjacentGroup.matches(".diff-decoration")) {
      return adjacentGroup;
    }

    adjacent =
      direction === "next" ? adjacentGroup.firstElementChild : adjacentGroup.lastElementChild;
  }

  if (adjacent?.matches(".diff-widget")) {
    return adjacentDiffRow(adjacent, direction);
  }

  return adjacent ?? undefined;
}

export interface EditingDiffComment {
  line: DiffCommentLine;
  reference: DiffCommentReference;
  targetId?: string;
  text: string;
}

export function useDiffComments({
  deviceId,
  workspaceId,
  repoPath,
  source,
  terminals,
  recentTerminalId,
  listError,
  sessionListErrors,
  listLoaded,
  initialComment,
  onCommentChange,
  scroll,
  onOpenTerminal,
  onOpenCompose,
}: {
  deviceId: string;
  workspaceId: string;
  repoPath: string;
  source: DiffCommentSource;
  terminals: ComposeTerminal[];
  recentTerminalId?: string;
  listError?: unknown;
  sessionListErrors?: SessionListErrorPresentation;
  listLoaded: boolean;
  initialComment?: EditingDiffComment;
  onCommentChange(comment: EditingDiffComment | undefined): void;
  scroll: RefObject<HTMLDivElement | null>;
  onOpenTerminal(): void;
  onOpenCompose(id: string): void;
}): DiffCommentControls {
  const { t } = useTranslation();
  const displayStates = useDeviceDisplayStates();
  const drafts = useComposeDrafts();

  const defaultTargetId =
    terminals.find((terminal) => terminal.id === recentTerminalId)?.id ?? terminals[0]?.id;

  const [selected, setSelected] = useState<DiffCommentLine | undefined>(initialComment?.line);
  const [editing, setEditingState] = useState<EditingDiffComment | undefined>(initialComment);
  const [added, setAdded] = useState<{ line: DiffCommentLine; terminal: ComposeTerminal }>();
  const [position, setPosition] = useState<{ top: number; right: number }>();
  const anchor = useRef<HTMLElement>(undefined);
  const button = useRef<HTMLButtonElement>(null);
  const [returnFocusRequested, setReturnFocusRequested] = useState(false);
  const focusEditorRequested = useRef(false);

  const mountEditor = useCallback((element: HTMLTextAreaElement | null): void => {
    if (!element || !focusEditorRequested.current) {
      return;
    }

    focusEditorRequested.current = false;
    element.focus({ preventScroll: true });
  }, []);

  function setEditing(comment: EditingDiffComment | undefined): void {
    onCommentChange(comment);
    setEditingState(comment);
  }

  const placeButton = useCallback(() => {
    const row = anchor.current;
    const container = scroll.current;

    if (!row?.isConnected || !container) {
      setPosition(undefined);

      return;
    }

    const bounds = container.getBoundingClientRect();
    const tableRow = row.closest("tr");
    const rowBounds = (tableRow ?? row).getBoundingClientRect();

    if (rowBounds.bottom <= bounds.top || rowBounds.top >= bounds.bottom) {
      setPosition(undefined);

      return;
    }

    const nextRow = adjacentDiffRow(tableRow, "next");
    const previousRow = adjacentDiffRow(tableRow, "previous");
    const buttonHeight = button.current?.offsetHeight ?? commentButtonMaximumHeight;

    const top =
      diffCommentButtonTop({
        selected: rowBounds,
        viewport: { top: bounds.top, bottom: bounds.top + container.clientHeight },
        nextRowTop: nextRow?.getBoundingClientRect().top,
        previousRowBottom: previousRow?.getBoundingClientRect().bottom,
        buttonHeight,
      }) - bounds.top;

    const right = bounds.right - Math.min(row.getBoundingClientRect().right, bounds.right);
    const nextPosition = { top, right };

    setPosition((previous) => {
      if (previous?.top === top && previous.right === right) {
        return previous;
      }

      return nextPosition;
    });

    return nextPosition;
  }, [scroll]);

  const updateAnchor = useCallback(
    (element: HTMLElement | undefined) => {
      anchor.current = element;
      placeButton();
    },
    [placeButton],
  );

  useEffect(() => {
    const container = scroll.current;

    if (!container) {
      return;
    }

    container.addEventListener("scroll", placeButton, { passive: true });
    const resize = new ResizeObserver(placeButton);

    resize.observe(container);

    return () => {
      container.removeEventListener("scroll", placeButton);
      resize.disconnect();
    };
  }, [scroll, placeButton]);

  useLayoutEffect(() => {
    placeButton();
  });

  useLayoutEffect(() => {
    if (!returnFocusRequested || editing) {
      return;
    }

    const row = anchor.current;

    if (!row?.isConnected) {
      setReturnFocusRequested(false);
      scroll.current?.focus({ preventScroll: true });

      return;
    }

    row.scrollIntoView({ block: "nearest", inline: "nearest" });
    const placement = placeButton();
    const entry = button.current;
    const container = scroll.current;

    if (!entry || !container || !placement) {
      return;
    }

    if (placement.top < 0) {
      container.scrollTop += placement.top;
    } else if (placement.top + entry.offsetHeight > container.clientHeight) {
      container.scrollTop += placement.top + entry.offsetHeight - container.clientHeight;
    }

    placeButton();
    setReturnFocusRequested(false);
    entry.focus({ preventScroll: true });
  }, [returnFocusRequested, editing, position, placeButton, scroll]);

  const clearSelection = (options?: { returnFocus: boolean }): void => {
    if (editing) {
      return;
    }

    if (options?.returnFocus && document.activeElement === button.current) {
      anchor.current?.closest<HTMLElement>("[data-diff-block]")?.focus({ preventScroll: true });
    }

    setSelected(undefined);
    setAdded(undefined);
    updateAnchor(undefined);
  };

  const chooseLine = (
    line: DiffCommentLine,
    element: HTMLElement,
    options?: { toggle: boolean },
  ): void => {
    if (editing) {
      return;
    }

    if (options?.toggle && selected && sameDiffCommentLine(selected, line)) {
      clearSelection();

      return;
    }

    setSelected(line);
    setAdded(undefined);
    updateAnchor(element);
  };

  const openComment = (line: DiffCommentLine, element?: HTMLElement): void => {
    if (editing) {
      return;
    }

    setSelected(line);
    setAdded(undefined);
    if (element) {
      updateAnchor(element);
    }

    focusEditorRequested.current = true;

    setEditing({
      line,
      reference: { path: childPath(repoPath, line.path), change: line.change, source },
      targetId: defaultTargetId,
      text: "",
    });
  };

  const closeComment = (): void => {
    setEditing(undefined);
  };

  const targetId = editing?.targetId ?? defaultTargetId;
  let loadingLabel: string | undefined;

  if (!listLoaded && !listError) {
    const deviceState = displayStates(deviceId);

    loadingLabel =
      deviceState.status === "online"
        ? t(($) => $.common.reading)
        : t(($) => $.common[deviceState.text]);
  }

  const editor = editing ? (
    <DiffCommentEditor
      deviceId={deviceId}
      terminals={terminals}
      sessionListErrors={sessionListErrors}
      listLoaded={listLoaded}
      loadingLabel={loadingLabel}
      targetId={targetId}
      text={editing.text}
      editorRef={mountEditor}
      onText={(text) => setEditing({ ...editing, text })}
      onTarget={(id) => setEditing({ ...editing, targetId: id })}
      onCancel={() => {
        setReturnFocusRequested(true);
        closeComment();
      }}
      onOpenTerminal={onOpenTerminal}
      onAdd={(method) => {
        const terminal = terminals.find((candidate) => candidate.id === targetId);

        if (!terminal || !editing.text.trim()) {
          return;
        }

        drafts
          .get({ deviceId, workspaceId, sessionId: terminal.id })
          .append(formatDiffComment(editing.reference, editing.text));

        setAdded({ line: editing.line, terminal });
        setReturnFocusRequested(method === "keyboard");
        closeComment();
      }}
    />
  ) : undefined;

  const feedback = added ? (
    <div
      role="status"
      className="flex flex-wrap items-center gap-2 bg-background px-3 py-2 font-sans text-xs"
    >
      <span>{t(($) => $.terminal.addedToCompose, { name: added.terminal.name })}</span>
      <Button
        variant="outline"
        className="min-h-7 px-2 text-xs"
        onClick={() => onOpenCompose(added.terminal.id)}
      >
        {t(($) => $.common.open)}
      </Button>
    </div>
  ) : undefined;

  let widget: { line: DiffCommentLine; content: ReactNode } | undefined;

  if (editing) {
    widget = { line: editing.line, content: editor };
  } else if (added) {
    widget = { line: added.line, content: feedback };
  }

  return {
    selected,
    chooseLine,
    clearSelection,
    openComment,
    updateAnchor,
    widget,
    button:
      selected && position && !editing ? (
        <div className="pointer-events-none absolute z-10" style={position}>
          <IconButton
            ref={button}
            label={t(($) => $.git.comment)}
            className="pointer-events-auto border border-border bg-background shadow-sm"
            onClick={() => openComment(selected)}
          >
            <PenLine />
          </IconButton>
        </div>
      ) : undefined,
  };
}

export function formatDiffComment(reference: DiffCommentReference, comment: string): string {
  const { change, source } = reference;
  const line = change.type === "normal" ? change.newLineNumber : change.lineNumber;
  let comparison: string;

  switch (source.side) {
    case "worktree":
      comparison = "unstaged";
      break;
    case "staged":
      comparison = "staged";
      break;
    case "commit":
      comparison = `commit ${source.commitOid.slice(0, 8)}`;
      break;
    case "compare":
      comparison = `vs ${source.baseName}`;
      break;
  }

  if (change.type === "delete") {
    comparison += ", old line";
  }

  let prefix = " ";

  if (change.type === "insert") {
    prefix = "+";
  } else if (change.type === "delete") {
    prefix = "-";
  }

  return `${reference.path}:${line} (${comparison})\n${prefix}${change.content}\n\n${comment}`;
}

export interface ComposeTerminal {
  id: string;
  name: string;
}

export function DiffCommentEditor({
  deviceId,
  terminals,
  sessionListErrors,
  listLoaded,
  loadingLabel,
  targetId,
  text,
  onTarget,
  onText,
  onAdd,
  onCancel,
  onOpenTerminal,
  editorRef,
}: {
  deviceId: string;
  terminals: ComposeTerminal[];
  sessionListErrors?: SessionListErrorPresentation;
  listLoaded: boolean;
  loadingLabel?: string;
  targetId?: string;
  text: string;
  onTarget(id: string): void;
  onText(text: string): void;
  onAdd(method: "keyboard" | "pointer"): void;
  onCancel(): void;
  onOpenTerminal(): void;
  editorRef?(element: HTMLTextAreaElement | null): void;
}): ReactNode {
  const { t } = useTranslation();
  const selected = terminals.find((terminal) => terminal.id === targetId);
  const canAdd = selected !== undefined && text.trim().length > 0;
  let terminalControl: ReactNode;

  if (terminals.length) {
    terminalControl = (
      <Menu>
        <MenuTrigger render={<Button variant="ghost" className="max-w-full justify-start" />}>
          <span className="truncate">
            {t(($) => $.terminal.composeTarget, {
              name: selected?.name ?? t(($) => $.terminal.selectSession),
            })}
          </span>
          <ChevronDown className="shrink-0" />
        </MenuTrigger>
        <MenuContent>
          <MenuRadioGroup value={targetId ?? ""} onValueChange={onTarget}>
            {terminals.map((terminal) => (
              <MenuRadioItem key={terminal.id} value={terminal.id}>
                <span className="max-w-72 break-all">{terminal.name}</span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuContent>
      </Menu>
    );
  } else if (listLoaded) {
    terminalControl = (
      <Button variant="outline" onClick={onOpenTerminal}>
        {t(($) => $.git.openWorkspaceTerminal)}
      </Button>
    );
  } else if (loadingLabel) {
    terminalControl = (
      <p role="status" className="text-xs text-muted-foreground">
        {loadingLabel}
      </p>
    );
  }

  return (
    <div
      className="space-y-2 border-y border-border bg-background p-3 font-sans text-sm text-foreground"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) {
          return;
        }

        if (event.key === "Escape") {
          event.stopPropagation();
          event.preventDefault();
          if (!text) {
            onCancel();
          }

          return;
        }

        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          event.stopPropagation();
          if (canAdd) {
            onAdd("keyboard");
          }
        }
      }}
    >
      {terminalControl}
      <SessionListErrorSlot
        deviceId={deviceId}
        location="comment"
        presentation={sessionListErrors}
        className="flex items-start gap-2 text-xs text-destructive empty:hidden"
      />
      <textarea
        ref={editorRef}
        aria-label={t(($) => $.git.comment)}
        placeholder={t(($) => $.git.commentPlaceholder)}
        className="block min-h-24 w-full resize-y rounded border border-input bg-background px-3 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring max-desk:text-base"
        rows={3}
        value={text}
        onChange={(event) => onText(event.target.value)}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={!canAdd}
          onClick={(event) => onAdd(event.detail === 0 ? "keyboard" : "pointer")}
        >
          {t(($) => $.terminal.addToCompose)}
        </Button>
        <Button variant="outline" onClick={onCancel}>
          {t(($) => $.common.cancel)}
        </Button>
      </div>
    </div>
  );
}

const commentButtonMaximumHeight = 44;
