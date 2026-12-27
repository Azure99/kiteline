import { getChangeKey, type ChangeData, type FileData, type ViewType } from "react-diff-view";
import {
  useCallback,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { PenLine } from "lucide-react";
import { Button } from "../components/ui/button";
import { IconButton } from "../components/icon-button";
import { childPath } from "../files/paths";
import { TextDraft } from "../lib/text-draft";
import { useComposeDrafts } from "../terminal/compose";
import type { GitDiffSource } from "@kiteline/shared/protocol";
import type { DiffPage, ReplaceReview } from "../workspace/pages";
import type { ReviewSection } from "./review";
import { shortOidLength } from "./diff-source-label";

export type DiffCommentSource = GitDiffSource & {
  version?: string;
};

export interface DiffCommentReference {
  path: string;
  change: ChangeData;
  source: DiffCommentSource;
  side?: "old" | "new";
}

export interface DiffCommentLine {
  path: string;
  change: ChangeData;
  side: "old" | "new";
}

export interface DiffCommentControls {
  selected?: DiffCommentLine;
  chooseLine(line: DiffCommentLine, options?: { toggle: boolean }): void;
  openComment(line: DiffCommentLine): void;
  widget?: { line: DiffCommentLine; content: ReactNode };
  button?: ReactNode;
}

export function diffCommentLine(
  file: Pick<FileData, "oldPath" | "newPath">,
  change: ChangeData,
  side: "old" | "new",
): DiffCommentLine {
  const old = change.type === "delete" || (change.type === "normal" && side === "old");

  return { path: old ? file.oldPath : file.newPath, change, side };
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
  oldPath?: string;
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
        rows.push({
          line: diffCommentLine(paths, change, "new"),
          changeKey,
          cellSide: "unified",
          oldPath: paths.oldPath,
        });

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
    if (line.change.type !== "normal") {
      return sameDiffCommentLine({ ...line, side: row.line.side }, row.line);
    }

    if (row.cellSide === "unified" && line.side === "old" && row.oldPath) {
      return sameDiffCommentLine(line, { ...row.line, side: "old", path: row.oldPath });
    }

    return sameDiffCommentLine(line, row.line);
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

export interface EditingDiffComment {
  sectionKey: string;
  line: DiffCommentLine;
  reference: DiffCommentReference;
  draft: TextDraft;
}

export function useDiffComments({
  deviceId,
  workspaceId,
  repoPath,
  source,
  page,
  sections,
  onReplace,
  onAdded,
}: {
  deviceId: string;
  workspaceId: string;
  repoPath: string;
  source: GitDiffSource;
  page: DiffPage;
  sections: ReviewSection[];
  onReplace: ReplaceReview;
  onAdded(): void;
}): {
  controlsFor(section: ReviewSection): DiffCommentControls;
  clearSelection(): void;
  editingKey?: string;
  detachedEditor?: ReactNode;
} {
  const { t } = useTranslation();
  const review = useComposeDrafts().review({ deviceId, workspaceId });

  const [selection, setSelection] = useState<
    { sectionKey: string; line: DiffCommentLine } | undefined
  >(page.comment);

  const editing: EditingDiffComment | undefined = page.comment;
  const focusEditorRequested = useRef(false);
  const origin = useRef<HTMLElement | null>(null);

  const mountEditor = useCallback((element: HTMLTextAreaElement | null): void => {
    if (element && focusEditorRequested.current) {
      focusEditorRequested.current = false;
      element.focus({ preventScroll: true });
      element.parentElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, []);

  const setEditing = useCallback(
    (comment: EditingDiffComment | undefined) => {
      onReplace(page.id, (current) => ({ ...current, comment }));
    },
    [onReplace, page.id],
  );

  function clearSelection(): void {
    if (!editing) {
      setSelection(undefined);
    }
  }

  const closeComment = useCallback(() => {
    setEditing(undefined);
    setSelection(undefined);
    origin.current?.focus({ preventScroll: true });
  }, [setEditing]);

  const widget = useMemo(() => {
    if (!editing) {
      return;
    }

    return {
      line: editing.line,
      content: (
        <DiffCommentEditor
          draft={editing.draft}
          editorRef={mountEditor}
          onCancel={closeComment}
          onAdd={() => {
            review.append(formatDiffComment(editing.reference, editing.draft.snapshot().text));
            closeComment();
            onAdded();
          }}
        />
      ),
    };
  }, [editing, mountEditor, closeComment, onAdded, review]);

  const editingSection = editing && sections.find((section) => section.key === editing.sectionKey);

  const attached =
    editingSection?.shown && editingSection.shown.version === editing?.reference.source.version;

  // Keep the original quotation when an update removed the patch we were editing.
  const detachedEditor = editing && !attached && (
    <div className="max-h-[45%] shrink-0 overflow-auto">
      <pre className="max-h-16 overflow-auto px-2 text-xs whitespace-pre-wrap">
        {formatDiffComment(editing.reference, "").trimEnd()}
      </pre>
      {widget?.content}
    </div>
  );

  function controlsFor(section: ReviewSection): DiffCommentControls {
    const sectionKey = section.key;
    const detached: boolean = !!editing && !attached;
    const selected = !detached && selection?.sectionKey === sectionKey ? selection.line : undefined;

    function openComment(line: DiffCommentLine): void {
      if (editing || !section.shown) {
        return;
      }

      setSelection({ sectionKey, line });
      focusEditorRequested.current = true;
      origin.current = document.activeElement?.closest<HTMLElement>("[data-diff-block]") ?? null;

      const version = section.shown.version;

      setEditing({
        sectionKey,
        line,
        reference: {
          ...line,
          path: childPath(repoPath, line.path),
          source: { ...source, version },
        },
        draft: new TextDraft({ text: "" }),
      });
    }

    return {
      selected,
      chooseLine(line, options) {
        if (editing) {
          return;
        }

        if (options?.toggle && selected && sameDiffCommentLine(selected, line)) {
          clearSelection();

          return;
        }

        setSelection({ sectionKey, line });
      },
      openComment,
      widget: attached && editing?.sectionKey === sectionKey ? widget : undefined,
      button:
        selected && !editing ? (
          <IconButton
            label={t(($) => $.git.comment)}
            className="absolute top-1/2 right-0 z-10 size-11 -translate-y-1/2 border border-border bg-primary text-primary-foreground shadow-sm hover:bg-primary can-hover:size-6"
            onClick={() => openComment(selected)}
          >
            <PenLine />
          </IconButton>
        ) : undefined,
    };
  }

  return {
    controlsFor,
    clearSelection,
    editingKey: attached ? editing?.sectionKey : undefined,
    detachedEditor,
  };
}

export function formatDiffComment(reference: DiffCommentReference, comment: string): string {
  const { change, source } = reference;
  const old = change.type === "delete" || (change.type === "normal" && reference.side === "old");
  let line: number;

  if (change.type === "normal") {
    line = old ? change.oldLineNumber : change.newLineNumber;
  } else {
    line = change.lineNumber;
  }

  let comparison: string;

  switch (source.side) {
    case "worktree":
      comparison = "unstaged";
      break;
    case "staged":
      comparison = "staged";
      break;
    case "commit":
      comparison = `commit ${source.commitOid.slice(0, shortOidLength)}`;
      if (source.parentOid) {
        comparison += ` vs ${source.parentOid.slice(0, shortOidLength)}`;
      }

      break;
    case "compare":
      comparison = `${source.baseOid.slice(0, shortOidLength)} → ${source.tipOid?.slice(0, shortOidLength) ?? "worktree"}`;
      break;
  }

  if (source.version && source.side !== "commit") {
    if (source.side !== "compare" || !source.tipOid) {
      comparison += `, version ${source.version.slice(0, shortOidLength)}`;
    }
  }

  if (old) {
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

export function DiffCommentEditor({
  draft,
  onAdd,
  onCancel,
  editorRef,
}: {
  draft: TextDraft;
  onAdd(): void;
  onCancel(): void;
  editorRef?(element: HTMLTextAreaElement | null): void;
}): ReactNode {
  const { t } = useTranslation();

  // Subscribe here so each keystroke updates the editor without rerendering the diff.
  const { text } = useSyncExternalStore(draft.subscribe, draft.snapshot, draft.snapshot);
  const canAdd: boolean = text.trim().length > 0;

  return (
    <div
      className="scroll-mt-14 space-y-1 border-y border-border bg-background p-2 font-sans text-sm text-foreground"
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
            onAdd();
          }
        }
      }}
    >
      <textarea
        ref={editorRef}
        aria-label={t(($) => $.git.comment)}
        placeholder={t(($) => $.git.commentPlaceholder)}
        className="block min-h-16 w-full resize-y rounded border border-input bg-background px-3 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring max-desk:text-base"
        rows={2}
        value={text}
        onChange={(event) => draft.setText(event.currentTarget.value)}
      />
      <div className="flex flex-wrap gap-2">
        <Button disabled={!canAdd} onClick={onAdd}>
          {t(($) => $.git.addToReview)}
        </Button>
        <Button variant="outline" onClick={onCancel}>
          {t(($) => $.common.cancel)}
        </Button>
      </div>
    </div>
  );
}
