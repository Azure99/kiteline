import { useResourceRetry } from "../lib/use-resource-retry";
import { useTranslation } from "react-i18next";
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  Decoration,
  Diff,
  Hunk,
  getChangeKey,
  parseDiff,
  type FileData,
  type ViewType,
} from "react-diff-view";
import type { LanguageSupport } from "@codemirror/language";
import { codeLanguage } from "../lib/code-language";
import { diffTokens } from "./highlight";
import type { InlineHunk } from "./inline-diff";
import type { GitDiff } from "@kiteline/shared/protocol";
import { useCanHover } from "../lib/use-can-hover";
import {
  diffCommentLine,
  diffCommentRows,
  diffCommentCell,
  findDiffCommentRow,
  type DiffCommentControls,
  type DiffCommentRow,
} from "./diff-comment";

interface OpenLine {
  (location: { line: number; side: "old" | "new"; focusContent?: boolean }): void;
}

interface PatchProps {
  value: GitDiff;
  viewType: ViewType;
  onOpenLine: OpenLine;
  openLineLabel: string;
  comments: DiffCommentControls;
}

export function Patch({
  value,
  viewType,
  onOpenLine,
  openLineLabel,
  comments,
}: PatchProps): ReactElement {
  const handlers = useRef({ onOpenLine, comments });
  const { selected, widget, button } = comments;

  useLayoutEffect(() => {
    handlers.current = { onOpenLine, comments };
  });

  // Refreshing the surrounding file list must not repaint every unchanged row.
  return useMemo(
    () => (
      <PatchContents
        value={value}
        viewType={viewType}
        openLineLabel={openLineLabel}
        onOpenLine={(location) => handlers.current.onOpenLine(location)}
        comments={{
          selected,
          widget,
          button,
          chooseLine: (line, options) => handlers.current.comments.chooseLine(line, options),
          openComment: (line) => handlers.current.comments.openComment(line),
        }}
      />
    ),
    [value, viewType, openLineLabel, selected, widget, button],
  );
}

function PatchContents({
  value,
  viewType,
  onOpenLine,
  openLineLabel,
  comments,
}: PatchProps): ReactElement {
  const { t } = useTranslation();

  const parsed = useMemo(() => {
    if (value.truncated) {
      return { reason: "diffTruncated" as const };
    }

    if (value.patch.split("\n").length > diffRenderLines) {
      return { reason: "diffLineLimit" as const };
    }

    try {
      const files = parseDiff(value.patch);

      if (!files.length && value.patch.trim()) {
        return { reason: "diffUnstructured" as const };
      }

      if (
        !files.some((file) => file.hunks.length) &&
        value.patch
          .split("\n")
          .some(
            (line) =>
              line &&
              !/^(diff --git |old mode |new mode |deleted file mode |new file mode |similarity index |dissimilarity index |rename from |rename to |copy from |copy to |index |Binary files )/.test(
                line,
              ),
          )
      ) {
        return { reason: "diffUnparsed" as const };
      }

      return { files };
    } catch {
      return { reason: "diffParseFailed" as const };
    }
  }, [value.patch, value.truncated]);

  const files = parsed.files;
  const resourceRetry = useResourceRetry();

  const [inline, setInline] = useState<
    { files: FileData[] } & (
      | { result: InlineHunk[][]; error?: never }
      | { result?: never; error: unknown }
    )
  >();

  const [aligned, setAligned] = useState<typeof inline>();
  const editing = !!comments.widget;

  useLayoutEffect(() => {
    // Realigning split rows remounts an editor that is already receiving keystrokes.
    if (!editing) {
      setAligned(inline);
    }
  }, [editing, inline]);

  const matching = aligned?.files === files ? aligned : undefined;

  useEffect(() => {
    if (!files?.some((file) => file.hunks.length)) {
      return;
    }

    let worker: Worker | undefined;

    const dispose = () => {
      if (!worker) {
        return;
      }

      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    };

    try {
      worker = new Worker(new URL("./inline-diff.worker.ts", import.meta.url), { type: "module" });

      worker.onmessage = ({ data }: MessageEvent<InlineHunk[][]>) => {
        setInline({ files, result: data });
        dispose();
      };

      worker.onerror = (event) => {
        event.preventDefault();
        setInline({ files, error: event.error ?? new Error(event.message) });
        dispose();
      };

      worker.postMessage(files);
    } catch (error) {
      setInline({ files, error });
      dispose();
    }

    return dispose;
  }, [files, resourceRetry]);

  const fallback = useMemo(() => {
    if (!parsed.reason) {
      return;
    }

    const bytes = new TextEncoder().encode(value.patch);
    const truncated = bytes.length > diffRawBytes;

    return {
      text: new TextDecoder().decode(bytes.subarray(0, diffRawBytes), { stream: truncated }),
      truncated,
    };
  }, [parsed.reason, value.patch]);

  const summary = value.summary;
  const referencePaths = { oldPath: summary.oldPath ?? summary.path, newPath: summary.path };

  const mappedFiles = files?.map((file) => ({
    file,
    rows: diffCommentRows(file, referencePaths, viewType),
  }));

  // A type change has two blocks for the same path, but only one owns the anchor.
  let selectedBlock: { file: FileData; row: DiffCommentRow } | undefined;

  if (comments.selected && mappedFiles) {
    for (const { file, rows } of mappedFiles) {
      const row: DiffCommentRow | undefined = findDiffCommentRow(rows, comments.selected);

      if (row) {
        selectedBlock = { file, row };
        break;
      }
    }
  }

  const widgetExists = mappedFiles?.some(({ rows }) =>
    findDiffCommentRow(rows, comments.widget?.line),
  );

  return (
    <>
      {summary.binary && (
        <p className="px-4 py-2 text-xs text-muted-foreground">
          {t(($) => $.git.binaryNamed, { path: summary.path })}
        </p>
      )}
      {summary.oldMode && summary.newMode && summary.oldMode !== summary.newMode && (
        <p className="px-4 py-2 text-xs text-muted-foreground">
          {t(($) => $.git.fileMode)} {summary.oldMode} → {summary.newMode}
        </p>
      )}
      {matching && !matching.result && (
        <div role="status" className="px-4 py-2 text-xs text-muted-foreground">
          {t(($) => $.git.inlineUnavailable)}
        </div>
      )}
      {parsed.reason ? (
        <>
          <p role="status" className="px-4 py-2 text-xs">
            {t(($) => $.git[parsed.reason!])}
            {fallback?.truncated && <span className="ml-1">{t(($) => $.git.rawPatchLimited)}</span>}
          </p>
          <pre className="w-max min-w-full px-4 py-3 font-mono text-xs">{fallback?.text}</pre>
        </>
      ) : (
        mappedFiles?.map(({ file, rows }, index) => (
          <DiffBlock
            key={index}
            file={file}
            viewType={viewType}
            inline={matching?.result?.[index]}
            onOpenLine={onOpenLine}
            openLineLabel={openLineLabel}
            comments={comments}
            commentRows={rows}
            selectedCommentRow={file === selectedBlock?.file ? selectedBlock.row : undefined}
            referencePaths={referencePaths}
          />
        ))
      )}
      {!widgetExists && comments.widget?.content}
    </>
  );
}

function DiffBlock({
  file,
  viewType,
  inline,
  onOpenLine,
  openLineLabel,
  comments,
  referencePaths,
  commentRows,
  selectedCommentRow,
}: {
  file: FileData;
  viewType: ViewType;
  inline?: InlineHunk[];
  onOpenLine?: OpenLine;
  openLineLabel?: string;
  comments: DiffCommentControls;
  referencePaths: Pick<FileData, "oldPath" | "newPath">;
  commentRows: DiffCommentRow[];
  selectedCommentRow?: DiffCommentRow;
}): ReactElement {
  const { t } = useTranslation();
  const resourceRetry = useResourceRetry();
  const block = useRef<HTMLDivElement>(null);

  const pointer = useRef<{ id: number; x: number; y: number; dragged: boolean; started: number }>(
    undefined,
  );

  const selectedCommentChange = selectedCommentRow?.line.change;

  const canHover = useCanHover();

  const widget = comments.widget;
  const widgetChange = findDiffCommentRow(commentRows, widget?.line)?.line.change;

  const [support, setSupport] = useState<{
    oldPath: string;
    newPath: string;
    old?: LanguageSupport;
    new?: LanguageSupport;
    error?: unknown;
  }>();

  const { oldPath, newPath } = file;
  const oldLanguage = codeLanguage(oldPath);
  const newLanguage = codeLanguage(newPath);

  useEffect(() => {
    let active = true;

    void Promise.all([oldLanguage?.load(), newLanguage?.load()]).then(
      ([old, next]) => {
        if (active) {
          setSupport({ oldPath, newPath, old, new: next });
        }
      },
      (error) => {
        if (active) {
          setSupport({ oldPath, newPath, error });
        }
      },
    );

    return () => {
      active = false;
    };
  }, [oldPath, newPath, oldLanguage, newLanguage, resourceRetry]);

  const matching =
    support?.oldPath === file.oldPath && support?.newPath === file.newPath ? support : undefined;

  // Reuse loaded support so warm diffs do not rebuild a plain-text table before highlighting.
  const languagesLoaded =
    (!oldLanguage || oldLanguage.support !== undefined) &&
    (!newLanguage || newLanguage.support !== undefined);

  let oldSupport: LanguageSupport | undefined;
  let newSupport: LanguageSupport | undefined;

  if (matching) {
    oldSupport = matching.old;
    newSupport = matching.new;
  } else if (languagesLoaded) {
    oldSupport = oldLanguage?.support;
    newSupport = newLanguage?.support;
  }

  const tokens = useMemo(
    () => diffTokens(file, oldSupport, newSupport, inline),
    [file, oldSupport, newSupport, inline],
  );

  const largestLineNumber = file.hunks.reduce(
    (largest, hunk) =>
      Math.max(largest, hunk.oldStart + hunk.oldLines - 1, hunk.newStart + hunk.newLines - 1),
    1,
  );

  const gutterWidth = `${String(largestLineNumber).length + 4}ch`;

  const displayPath: string =
    file.type === "delete" ? referencePaths.oldPath : referencePaths.newPath;

  return (
    <div
      ref={block}
      data-diff-block=""
      tabIndex={0}
      aria-label={`${t(($) => $.git.diffRegion)}: ${displayPath}`}
      style={{ "--kiteline-diff-gutter-width": gutterWidth } as CSSProperties}
      className="outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&_.diff-gutter]:relative"
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) {
          return;
        }

        if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Enter") {
          return;
        }

        event.preventDefault();
        const current = commentRows.findIndex((row) => row === selectedCommentRow);
        let index = Math.max(0, current);

        if (event.key === "ArrowDown") {
          index = Math.min(commentRows.length - 1, current + 1);
        }

        if (event.key === "ArrowUp") {
          index = Math.max(0, current - 1);
        }

        const row = commentRows[index];

        if (!row) {
          return;
        }

        const element = diffCommentCell(block.current, row);

        if (!element) {
          return;
        }

        element.scrollIntoView({ block: "nearest", inline: "nearest" });
        if (event.key === "Enter") {
          comments.openComment(row.line);
        } else {
          comments.chooseLine(row.line);
        }
      }}
    >
      {!!matching?.error && (
        <div role="status" className="px-4 py-2 text-xs text-muted-foreground">
          {t(($) => $.common.syntaxUnavailable)}
        </div>
      )}
      <Diff
        viewType={viewType}
        optimizeSelection
        diffType={file.type}
        hunks={file.hunks}
        tokens={tokens}
        className="kiteline-diff"
        selectedChanges={selectedCommentChange ? [getChangeKey(selectedCommentChange)] : []}
        widgets={
          widgetChange && widget ? { [getChangeKey(widgetChange)]: widget.content } : undefined
        }
        codeEvents={{
          onPointerDown: (_args, event) => {
            if (!event.isPrimary || event.button !== 0) {
              return;
            }

            pointer.current = {
              id: event.pointerId,
              x: event.clientX,
              y: event.clientY,
              dragged: false,
              started: event.timeStamp,
            };
          },
          onPointerMove: (_args, event) => {
            const active = pointer.current;

            if (!active || active.id !== event.pointerId) {
              return;
            }

            if (
              Math.hypot(event.clientX - active.x, event.clientY - active.y) > diffTapMovementLimit
            ) {
              active.dragged = true;
            }
          },
          onPointerCancel: () => {
            pointer.current = undefined;
          },
          onPointerUp: ({ change, side }, event) => {
            const active = pointer.current;

            pointer.current = undefined;
            if (!active || active.id !== event.pointerId || active.dragged) {
              return;
            }

            if (event.timeStamp - active.started > diffTapDurationLimit || !change) {
              return;
            }

            if (window.getSelection()?.isCollapsed === false) {
              return;
            }

            comments.chooseLine(diffCommentLine(referencePaths, change, side ?? "new"), {
              toggle: true,
            });
          },
        }}
        renderGutter={({ change, side, renderDefault }) => {
          const lineNumber: ReactNode = renderDefault();
          let marker: string = "";

          if (side === "new" || (viewType === "split" && side === "old")) {
            if (change.type === "insert") {
              marker = "+";
            } else if (change.type === "delete") {
              marker = "−";
            }
          }

          const content = (
            <span aria-hidden="true" className="select-none">
              {lineNumber}
              <span className="diff-gutter-marker">{marker}</span>
            </span>
          );

          const commentSide = viewType === "split" ? selectedCommentRow?.line.side : "old";

          if (selectedCommentChange === change && comments.button && commentSide === side) {
            return (
              <>
                {content}
                {comments.button}
              </>
            );
          }

          if (!canHover || !onOpenLine || !lineNumber) {
            return content;
          }

          const line = Number(lineNumber);

          if (!Number.isSafeInteger(line) || line <= 0) {
            return content;
          }

          const label = openLineLabel ?? t(($) => $.git.openWorktreeLine, { line });

          return (
            <button
              type="button"
              aria-label={label}
              title={label}
              className="w-full cursor-pointer hover:bg-primary-soft hover:text-primary focus-visible:outline-2 focus-visible:outline-primary"
              onClick={() => onOpenLine({ line, side })}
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
                onOpenLine({ line, side, focusContent: true });
              }}
            >
              {content}
            </button>
          );
        }}
        renderToken={(token, renderDefault, index) =>
          token.type === "empty" ? <br key={index} /> : renderDefault(token, index)
        }
      >
        {(hunks) =>
          hunks.map((hunk, index) => (
            <Fragment key={hunk.content}>
              <Decoration className="bg-primary-soft text-muted-foreground">
                <span className="block px-2 py-1">{hunk.content}</span>
              </Decoration>
              {viewType === "split" && inline ? (
                inline[index]!.rows.map(([old, next], row) => (
                  <Hunk
                    key={row}
                    hunk={{
                      ...hunk,
                      changes: (old === next ? [old] : [old, next])
                        .filter((change) => change !== null)
                        .map((change) => hunk.changes[change]!),
                    }}
                  />
                ))
              ) : (
                <Hunk hunk={hunk} />
              )}
            </Fragment>
          ))
        }
      </Diff>
      {(file.oldEndingNewLine === false || file.newEndingNewLine === false) && (
        <p className="border-t border-border px-4 py-2 text-xs text-muted-foreground">
          {t(($) => {
            if (file.oldEndingNewLine === false && file.newEndingNewLine === false) {
              return $.git.noNewlineBoth;
            }

            return file.oldEndingNewLine === false ? $.git.noNewlineOld : $.git.noNewlineNew;
          })}
        </p>
      )}
    </div>
  );
}

export const diffRenderLines = 2000;
const diffRawBytes = 32 * 1024;
const diffTapMovementLimit = 8;
const diffTapDurationLimit = 500;
