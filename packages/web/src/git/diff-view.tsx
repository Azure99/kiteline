import { useResourceRetry } from "../lib/use-resource-retry";
import { useTranslation } from "react-i18next";
import {
  Fragment,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type RefObject,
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
import type { ReviewPatch } from "./review";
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
  value: ReviewPatch;
  viewType: ViewType;
  committed: boolean;
  onSplitReady(): void;
  fileRoot: RefObject<HTMLDivElement | null>;
  onOpenLine: OpenLine;
  openLineLabel: string;
  comments: DiffCommentControls;
}

export function PatchLoading(): ReactElement {
  const { t } = useTranslation();

  return (
    <div data-review-loading="" role="status" className="p-2 text-xs text-muted-foreground">
      {t(($) => $.common.reading)}
    </div>
  );
}

export function Patch(props: PatchProps): ReactElement {
  const { value, viewType, committed, fileRoot, openLineLabel, comments } = props;
  const handlers = useRef(props);
  const { selected, widget, button } = comments;

  useLayoutEffect(() => {
    handlers.current = props;
  });

  // Refreshing the surrounding file list must not repaint every unchanged row.
  return useMemo(
    () => (
      <PatchContents
        key={value.version}
        value={value}
        viewType={viewType}
        committed={committed}
        onSplitReady={() => handlers.current.onSplitReady()}
        fileRoot={fileRoot}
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
    [value, viewType, committed, fileRoot, openLineLabel, selected, widget, button],
  );
}

// Redrawing existing lines can remove a selection endpoint.
function afterDiffSelection(
  root: HTMLElement | null,
  apply: () => void,
  signal?: AbortSignal,
): () => void {
  function update(): void {
    const selection: Selection | null = window.getSelection();

    // A drag may cover an entire file with both endpoints outside it.
    if (root && selection && !selection.isCollapsed && selection.containsNode(root, true)) {
      return;
    }

    document.removeEventListener("selectionchange", update);
    apply();
  }

  document.addEventListener("selectionchange", update, { signal });
  if (!signal?.aborted) {
    update();
  }

  return () => document.removeEventListener("selectionchange", update);
}

function hasReplacements(file: FileData): boolean {
  return file.hunks.some(({ changes }) =>
    changes.some(
      (change, index) => change.type === "insert" && changes[index - 1]?.type === "delete",
    ),
  );
}

type PatchFallback =
  | "diffTruncated"
  | "diffLineLimit"
  | "diffUnstructured"
  | "diffUnparsed"
  | "diffParseFailed";

type ParsedPatch =
  | { files: FileData[]; canPair: boolean; reason?: never }
  | { files?: never; canPair?: never; reason: PatchFallback };

function parsePatch(value: ReviewPatch): ParsedPatch {
  if (value.alignment) {
    return { files: value.alignment.files, canPair: true };
  }

  if (value.truncated) {
    return { reason: "diffTruncated" };
  }

  if (value.patch.split("\n").length > diffRenderLines) {
    return { reason: "diffLineLimit" };
  }

  try {
    const files = parseDiff(value.patch);

    if (!files.length && value.patch.trim()) {
      return { reason: "diffUnstructured" };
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
      return { reason: "diffUnparsed" };
    }

    return { files, canPair: files.some(hasReplacements) };
  } catch {
    return { reason: "diffParseFailed" };
  }
}

type Alignment = NonNullable<ReviewPatch["alignment"]>;

function alignPatch(files: FileData[], signal: AbortSignal): Promise<Alignment> {
  return new Promise((resolve) => {
    let worker: Worker | undefined;

    function finish(result: Alignment["result"]): void {
      signal.removeEventListener("abort", unavailable);
      worker?.terminate();
      resolve({ files, result });
    }

    function unavailable(): void {
      finish("unavailable");
    }

    try {
      signal.throwIfAborted();
      worker = new Worker(new URL("./inline-diff.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }: MessageEvent<InlineHunk[][]>) => finish(data);

      worker.onerror = (event) => {
        event.preventDefault();
        unavailable();
      };

      signal.addEventListener("abort", unavailable);
      worker.postMessage(files);
    } catch {
      unavailable();
    }
  });
}

// Prepare only an incoming patch. The current rows stay interactive until it is ready.
export async function prepareSplitPatch(
  patch: ReviewPatch,
  signal: AbortSignal,
): Promise<ReviewPatch> {
  const parsed: ParsedPatch = parsePatch(patch);

  return parsed.canPair ? { ...patch, alignment: await alignPatch(parsed.files, signal) } : patch;
}

function PatchContents(props: PatchProps): ReactElement {
  const { value, viewType, fileRoot, comments } = props;
  const { t } = useTranslation();
  const [parsed] = useState(() => parsePatch(value));
  const files = parsed.files;
  const resourceRetry = useResourceRetry();
  const [inline, setInline] = useState<Alignment>();
  const matching = inline ?? value.alignment;
  const unavailable: boolean = matching?.result === "unavailable";
  const ready: boolean = !!matching && !unavailable;
  const [unpaired, setUnpaired] = useState(false);
  const splitPairs: boolean = viewType === "split" && !!parsed.canPair;
  const canAlign: boolean = splitPairs && !unpaired;
  const editing: boolean = !!comments.widget;

  const waitingForPairs: boolean = !props.committed && canAlign && !matching && !editing;

  const aligned: boolean = canAlign && ready;
  const restorePosition = useEffectEvent(props.onSplitReady);

  useLayoutEffect(() => {
    // Restore a local pairing before the next keystroke. A replacement list already
    // has its rows paired and must be positioned by the viewport with the new indices.
    if (aligned && inline) {
      restorePosition();
    }
  }, [aligned, inline]);

  useLayoutEffect(() => {
    // Pin only rows already shown in split view, such as a failed worker's fallback.
    if (viewType !== "split" || !ready) {
      setUnpaired(splitPairs && !waitingForPairs);
    } else if (unpaired && !editing) {
      return afterDiffSelection(fileRoot.current, () => setUnpaired(false));
    }
  }, [viewType, splitPairs, waitingForPairs, ready, unpaired, editing, fileRoot]);

  const showInline = useEffectEvent((alignment: Alignment, signal: AbortSignal): void => {
    if (signal.aborted) {
      return;
    }

    if (waitingForPairs || alignment.result === "unavailable") {
      setInline(alignment);
    } else {
      afterDiffSelection(fileRoot.current, () => setInline(alignment), signal);
    }
  });

  useEffect(() => {
    // Reconnecting must not invalidate rows already aligned for this patch.
    if (ready || !files?.some((file) => file.hunks.length)) {
      return;
    }

    if (value.alignment && !resourceRetry) {
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;

    void alignPatch(files, signal).then((alignment: Alignment) => showInline(alignment, signal));

    return () => controller.abort();
  }, [files, ready, value.alignment, resourceRetry]);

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

  if (waitingForPairs) {
    return <PatchLoading />;
  }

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
        <div role="note" className="px-4 py-2 text-xs text-muted-foreground">
          {t(($) => $.git.binaryNamed, { path: summary.path })}
        </div>
      )}
      {summary.oldMode && summary.newMode && summary.oldMode !== summary.newMode && (
        <div role="note" className="px-4 py-2 text-xs text-muted-foreground">
          {t(($) => $.git.fileMode)} {summary.oldMode} → {summary.newMode}
        </div>
      )}
      {parsed.reason ? (
        <>
          <div role="status" className="px-4 py-2 text-xs">
            {t(($) => $.git[parsed.reason!])}
            {fallback?.truncated && <span className="ml-1">{t(($) => $.git.rawPatchLimited)}</span>}
          </div>
          <pre className="w-max min-w-full px-4 py-3 font-mono text-xs">{fallback?.text}</pre>
        </>
      ) : (
        mappedFiles?.map(({ file, rows }, index) => (
          <DiffBlock
            key={index}
            file={file}
            patch={props}
            inline={matching?.result === "unavailable" ? undefined : matching?.result[index]}
            inlineUnavailable={unavailable}
            aligned={aligned}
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
  patch,
  inline,
  inlineUnavailable,
  aligned,
  referencePaths,
  commentRows,
  selectedCommentRow,
}: {
  file: FileData;
  patch: Pick<PatchProps, "viewType" | "onOpenLine" | "openLineLabel" | "comments">;
  inline?: InlineHunk[];
  inlineUnavailable: boolean;
  aligned: boolean;
  referencePaths: Pick<FileData, "oldPath" | "newPath">;
  commentRows: DiffCommentRow[];
  selectedCommentRow?: DiffCommentRow;
}): ReactElement {
  const { t } = useTranslation();
  const resourceRetry = useResourceRetry();
  const block = useRef<HTMLDivElement>(null);
  const { viewType, onOpenLine, openLineLabel, comments } = patch;

  const pointer = useRef<{ id: number; x: number; y: number; dragged: boolean; started: number }>(
    undefined,
  );

  const selectedCommentChange = selectedCommentRow?.line.change;

  const canHover = useCanHover();

  const widget = comments.widget;
  const widgetChange = findDiffCommentRow(commentRows, widget?.line)?.line.change;

  const [support, setSupport] = useState<{
    old?: LanguageSupport;
    new?: LanguageSupport;
    error?: unknown;
  }>();

  const oldLanguage = codeLanguage(file.oldPath);
  const newLanguage = codeLanguage(file.newPath);

  // Check the cache only on entry. A later load must wait for any text selection.
  const cached = useMemo((): { old?: LanguageSupport; new?: LanguageSupport } | undefined => {
    if ((oldLanguage && !oldLanguage.support) || (newLanguage && !newLanguage.support)) {
      return;
    }

    return { old: oldLanguage?.support, new: newLanguage?.support };
  }, [oldLanguage, newLanguage]);

  useEffect(() => {
    if (cached) {
      return;
    }

    const controller = new AbortController();

    function show(result: NonNullable<typeof support>): void {
      afterDiffSelection(block.current, () => setSupport(result), controller.signal);
    }

    void Promise.all([oldLanguage?.load(), newLanguage?.load()]).then(
      ([old, next]) => show({ old, new: next }),
      (error: unknown) => show({ error }),
    );

    return () => controller.abort();
  }, [oldLanguage, newLanguage, cached, resourceRetry]);

  const { old: oldSupport, new: newSupport } = support ?? cached ?? {};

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
      <Diff
        viewType={viewType}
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

          if (!canHover || !lineNumber) {
            return content;
          }

          const line = Number(lineNumber);

          if (!Number.isSafeInteger(line) || line <= 0) {
            return content;
          }

          return (
            <button
              type="button"
              aria-label={openLineLabel}
              title={openLineLabel}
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
                {/* Resource failures must not insert a row above the text being read. */}
                <span className="flex gap-2 overflow-x-auto px-2 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                  {index === 0 && inlineUnavailable && (
                    <span role="status" className="font-sans whitespace-nowrap">
                      {t(($) => $.git.inlineUnavailable)}
                    </span>
                  )}
                  {index === 0 && !!support?.error && (
                    <span role="status" className="font-sans whitespace-nowrap">
                      {t(($) => $.common.syntaxUnavailable)}
                    </span>
                  )}
                  <span className="max-w-full flex-none">{hunk.content}</span>
                </span>
              </Decoration>
              {inline && aligned ? (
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
        <div role="note" className="border-t border-border px-4 py-2 text-xs text-muted-foreground">
          {t(($) => {
            if (file.oldEndingNewLine === false && file.newEndingNewLine === false) {
              return $.git.noNewlineBoth;
            }

            return file.oldEndingNewLine === false ? $.git.noNewlineOld : $.git.noNewlineNew;
          })}
        </div>
      )}
    </div>
  );
}

export const diffRenderLines = 2000;
const diffRawBytes = 32 * 1024;
const diffTapMovementLimit = 8;
const diffTapDurationLimit = 500;
