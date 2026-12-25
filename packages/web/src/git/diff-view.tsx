import { useResourceRetry } from "../lib/use-resource-retry";
import { useTranslation } from "react-i18next";
import {
  Fragment,
  useCallback,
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
import { type GitDiff, type RpcParams } from "@kiteline/shared/protocol";
import { ApiError, errorMessage, rpc } from "../lib/api";
import { Button } from "../components/ui/button";
import { ErrorNotice, ErrorDetails } from "../components/error-notice";
import { useGitStatusLabel } from "./status-label";
import { useRepoRead } from "./use-repos";
import { useWorkspaceChanges } from "../lib/use-workspace-refresh";
import type { RepoReadPrerequisite } from "./use-repos";
import {
  diffCommentLine,
  diffCommentRows,
  diffCommentCell,
  findDiffCommentRow,
  useDiffComments,
  type DiffCommentControls,
  type DiffComposeTargets,
  type EditingDiffComment,
  type DiffCommentRow,
} from "./diff-comment";

export type DiffTarget = {
  path: string;
} & (
  | { side: "worktree" | "staged" }
  | { side: "commit"; commitOid: string; parentOid?: string }
  | { side: "compare"; baseRef: string; baseName: string; untracked?: boolean }
);

export function diffRequestParams({
  workspaceId,
  repoId,
  target,
}: {
  workspaceId: string;
  repoId: string;
  target: DiffTarget;
}): RpcParams<"git.diff"> {
  if (target.side !== "compare") {
    return { workspaceId, repoId, ...target };
  }

  if (target.untracked) {
    return { workspaceId, repoId, side: "worktree", path: target.path };
  }

  return { workspaceId, repoId, side: "compare", baseRef: target.baseRef, path: target.path };
}

export interface DiffLineSelection {
  patch: string;
  line: number;
}

function comparisonUnavailable(error: unknown) {
  return (
    error instanceof ApiError &&
    error.code === "conflict" &&
    (error.details as { reason?: string } | undefined)?.reason === "change_unavailable"
  );
}

export function DiffView({
  deviceId,
  workspaceId,
  repoId,
  target,
  viewType,
  onReader,
  active = true,
  discovery,
  resource,
  onOtherSide,
  onChanges,
  onOpenLine,
  openLineLabel,
  initialScroll,
  onScrollPosition,
  initialLineSelection,
  onLineSelection,
  repoPath,
  compose,
  initialComment,
  onCommentChange,
}: {
  deviceId: string;
  workspaceId: string;
  repoId: string;
  repoPath: string;
  compose: DiffComposeTargets;
  initialComment?: EditingDiffComment;
  onCommentChange(comment: EditingDiffComment | undefined): void;
  target: DiffTarget;
  viewType: ViewType;
  onReader?(reader: { refresh(): Promise<void> } | undefined): void;
  active?: boolean;
  discovery: RepoReadPrerequisite;
  resource: object;
  onOtherSide?: () => void;
  onChanges?: () => void;
  onOpenLine?: (line: number, focusContent?: boolean) => void;
  openLineLabel?: string;
  initialScroll?: { top: number; left: number };
  onScrollPosition: (position: { top: number; left: number }) => void;
  initialLineSelection?: DiffLineSelection;
  onLineSelection: (selection: DiffLineSelection) => void;
}): ReactElement {
  const { t } = useTranslation();
  const scroll = useRef<HTMLDivElement>(null);
  const pendingScroll = useRef(initialScroll);
  const pendingFocus = useRef(initialComment ? undefined : initialLineSelection);

  const comments = useDiffComments({
    deviceId,
    workspaceId,
    repoPath,
    source: target,
    scroll,
    initialComment,
    onCommentChange,
    ...compose,
  });

  const restoreScroll = useCallback((patch: string) => {
    if (!scroll.current) {
      return;
    }

    if (pendingScroll.current) {
      scroll.current.scrollTop = pendingScroll.current.top;
      scroll.current.scrollLeft = pendingScroll.current.left;
    }

    pendingScroll.current = undefined;
    if (pendingFocus.current?.patch === patch) {
      scroll.current.focus({ preventScroll: true });
    }

    pendingFocus.current = undefined;
  }, []);

  const [value, setValue] = useState<GitDiff>();
  const [lineSelection, setLineSelection] = useState(initialLineSelection);
  const selectedLine = lineSelection?.patch === value?.patch ? lineSelection?.line : undefined;

  function chooseLine(line: number, focusContent?: boolean) {
    if (!value) {
      return;
    }

    const selection = { patch: value.patch, line };

    setLineSelection(selection);
    onLineSelection(selection);
    onOpenLine?.(line, focusContent);
  }

  const { error, busy, handle } = useRepoRead(repoId, discovery, {
    enabled: active,
    dependencies: [deviceId, workspaceId, repoId, target],
    resource,
    read: async ({ signal, commit }) => {
      try {
        return await rpc(
          deviceId,
          "git.diff",
          diffRequestParams({ workspaceId, repoId, target }),
          signal,
        );
      } catch (error) {
        if (comparisonUnavailable(error)) {
          commit(() => setValue(undefined));
        }

        throw error;
      }
    },
    receive: (result) => {
      setValue((old) =>
        old?.patch === result.patch &&
        old.truncated === result.truncated &&
        JSON.stringify(old.summary) === JSON.stringify(result.summary)
          ? old
          : result,
      );
    },
  });

  useLayoutEffect(() => {
    onReader?.(handle);

    return () => onReader?.(undefined);
  }, [handle, onReader]);

  useWorkspaceChanges({
    deviceId,
    workspaceId,
    repoId,
    path: target.side === "staged" ? undefined : target.path,
    active: active && target.side !== "commit",
    handle,
  });
  const unavailable = comparisonUnavailable(error);
  const historyFeedback = target.side === "commit";

  return (
    <section
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      aria-label={t(($) => $.git.diffRegion)}
      aria-busy={busy}
      onKeyDown={(event) => {
        if (event.key !== "Escape") {
          return;
        }

        comments.clearSelection({ returnFocus: true });
      }}
    >
      {historyFeedback && !!error && !unavailable && (
        <div
          role="alert"
          className="max-h-24 shrink-0 overflow-auto break-words border-b border-border px-4 py-2 text-xs text-destructive"
        >
          {value ? (
            <>
              {t(($) => $.git.staleDiff, { error: errorMessage(error, { diagnostic: false }) })}
              <ErrorDetails error={error} />
            </>
          ) : (
            <ErrorNotice error={error} />
          )}
        </div>
      )}
      <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <div
          ref={scroll}
          tabIndex={-1}
          className="scroll-area min-h-0 min-w-0 flex-1 overflow-auto"
          onScroll={(event) => {
            if (pendingScroll.current) {
              return;
            }

            onScrollPosition({
              top: event.currentTarget.scrollTop,
              left: event.currentTarget.scrollLeft,
            });
          }}
        >
          {unavailable && (
            <div className="space-y-3 p-4 text-sm text-muted-foreground">
              <p role="status">{t(($) => $.git.changeUnavailable)}</p>
              {target.side !== "commit" && (onOtherSide || onChanges) && (
                <div className="flex flex-wrap gap-2">
                  {onOtherSide && (
                    <Button variant="outline" onClick={onOtherSide}>
                      {t(($) =>
                        target.side === "worktree"
                          ? $.git.openStagedComparison
                          : $.git.openWorktreeComparison,
                      )}
                    </Button>
                  )}
                  {onChanges && (
                    <Button variant="outline" onClick={onChanges}>
                      {t(($) => $.git.backToChanges)}
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
          {!!error && !unavailable && !historyFeedback && (
            <div role="alert" className="break-words p-4 text-sm text-destructive">
              {value ? (
                <>
                  {t(($) => $.git.staleDiff, { error: errorMessage(error, { diagnostic: false }) })}
                  <ErrorDetails error={error} />
                </>
              ) : (
                <ErrorNotice error={error} />
              )}
            </div>
          )}
          {busy && !value && (
            <p role="status" className="p-4 text-sm text-muted-foreground">
              {t(($) => $.common.reading)}
            </p>
          )}
          {value && (
            <Patch
              value={value}
              viewType={viewType}
              onOpenLine={onOpenLine ? chooseLine : undefined}
              openLineLabel={openLineLabel}
              selectedLine={selectedLine}
              onReady={restoreScroll}
              comments={comments}
            />
          )}
          {!value && comments.widget?.content}
        </div>
        {comments.button}
      </div>
    </section>
  );
}

export function Patch({
  value,
  viewType,
  onOpenLine,
  openLineLabel,
  selectedLine,
  onReady,
  comments,
}: {
  value: GitDiff;
  viewType: ViewType;
  onOpenLine?: (line: number, focusContent?: boolean) => void;
  openLineLabel?: string;
  selectedLine?: number;
  onReady: (patch: string) => void;
  comments: DiffCommentControls;
}): ReactElement {
  const { t } = useTranslation();
  const statusLabel = useGitStatusLabel();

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

  const matching = inline?.files === files ? inline : undefined;
  const needsInline = files?.some((file) => file.hunks.length);

  // Inline alignment changes row heights, so restore saved scroll after that layout settles.
  useLayoutEffect(() => {
    if (!needsInline || matching) {
      onReady(value.patch);
    }
  }, [needsInline, matching, onReady, value.patch]);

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

  useLayoutEffect((): void => {
    if (comments.selected && !selectedBlock) {
      comments.updateAnchor(undefined);
    }
  });

  const widgetExists = mappedFiles?.some(({ rows }) =>
    findDiffCommentRow(rows, comments.widget?.line),
  );

  return (
    <>
      {!parsed.reason && needsInline && (
        <p className="hidden border-b border-border px-3 py-1 text-xs text-muted-foreground desk:block">
          {t(($) => $.git.commentKeyboardHelp)}
        </p>
      )}
      {(summary.status ||
        summary.oldPath ||
        summary.binary ||
        summary.oldMode !== summary.newMode) && (
        <div className="space-y-1 border-b border-border px-4 py-2 text-xs text-muted-foreground">
          {summary.oldPath && (
            <p className="break-all">
              {summary.oldPath} → {summary.path}
            </p>
          )}
          <p>
            {statusLabel(summary.status)}
            {summary.binary ? ` · ${t(($) => $.git.binaryNamed, { path: summary.path })}` : ""}
            {summary.oldMode !== summary.newMode
              ? ` · ${t(($) => $.git.fileMode)}: ${summary.oldMode ?? t(($) => $.git.none)} → ${summary.newMode ?? t(($) => $.git.none)}`
              : ""}
          </p>
        </div>
      )}
      {needsInline && !matching && (
        <p role="status" className="px-4 py-2 text-xs text-muted-foreground">
          {t(($) => $.git.inlineComputing)}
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
            patch={value.patch}
            inline={matching?.result?.[index]}
            onOpenLine={
              summary.newMode === "100644" || summary.newMode === "100755" ? onOpenLine : undefined
            }
            openLineLabel={openLineLabel}
            selectedLine={selectedLine}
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
  patch,
  inline,
  onOpenLine,
  openLineLabel,
  selectedLine,
  comments,
  referencePaths,
  commentRows,
  selectedCommentRow,
}: {
  file: FileData;
  viewType: ViewType;
  patch: string;
  inline?: InlineHunk[];
  onOpenLine?: (line: number, focusContent?: boolean) => void;
  openLineLabel?: string;
  selectedLine?: number;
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

  useLayoutEffect((): void => {
    if (selectedCommentRow) {
      comments.updateAnchor(diffCommentCell(block.current, selectedCommentRow));
    }
  });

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

  const selectedChange =
    selectedLine === undefined
      ? undefined
      : commentRows
          .map((row) => row.line.change)
          .find(
            (change) =>
              change.type !== "delete" &&
              (change.type === "normal" ? change.newLineNumber : change.lineNumber) ===
                selectedLine,
          );

  const displayPath: string =
    file.type === "delete" ? referencePaths.oldPath : referencePaths.newPath;

  return (
    <div
      ref={block}
      data-diff-block=""
      tabIndex={0}
      aria-label={`${t(($) => $.git.diffRegion)}: ${displayPath}`}
      style={{ "--kiteline-diff-gutter-width": gutterWidth } as CSSProperties}
      className="outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-desk:[&_.diff-gutter]:relative"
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
          comments.openComment(row.line, element);
        } else {
          comments.chooseLine(row.line, element);
        }
      }}
    >
      {!!matching?.error && (
        <div role="status" className="px-4 py-2 text-xs text-muted-foreground">
          {t(($) => $.common.syntaxUnavailable)}
        </div>
      )}
      <Diff
        // Replacing the token subtree avoids React's quadratic sibling insertion on long lines.
        key={`${oldSupport || newSupport ? patch : "plain"}:${!!inline}`}
        viewType={viewType}
        optimizeSelection
        diffType={file.type}
        hunks={file.hunks}
        tokens={tokens}
        className="kiteline-diff"
        selectedChanges={[selectedChange, selectedCommentChange]
          .filter((change) => change !== undefined)
          .map(getChangeKey)}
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

            comments.chooseLine(
              diffCommentLine(referencePaths, change, side ?? "new"),
              event.currentTarget,
              { toggle: true },
            );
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

          if (side !== "new" || change.type === "delete" || !onOpenLine) {
            return content;
          }

          const line = change.type === "normal" ? change.newLineNumber : change.lineNumber;

          const label = openLineLabel
            ? `${t(($) => $.git.worktreeLine, { line })}: ${openLineLabel}`
            : t(($) => $.git.openWorktreeLine, { line });

          return (
            <button
              type="button"
              aria-label={label}
              title={label}
              className="w-full cursor-pointer text-primary underline decoration-dotted underline-offset-2 hover:bg-primary-soft focus-visible:outline-2 focus-visible:outline-primary max-desk:absolute max-desk:inset-0 max-desk:flex max-desk:h-full max-desk:items-start max-desk:justify-end max-desk:pr-[1ch]"
              onClick={() => onOpenLine(line)}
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
                onOpenLine(line, true);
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

const diffRenderLines = 2000;
const diffRawBytes = 32 * 1024;
const diffTapMovementLimit = 8;
const diffTapDurationLimit = 500;
