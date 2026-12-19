import { readController, type ReadIO } from "../lib/read-controller";
import { useRead } from "../lib/use-read";
import { newId } from "../lib/id";
import { ErrorDetails, ErrorNotice } from "../components/error-notice";
import { useTranslation } from "react-i18next";
import { useEffect, useRef, useState, type ReactNode, type ReactElement } from "react";
import { Copy, FolderInput, Trash2 } from "lucide-react";
import type {
  CopyItem,
  Entry,
  FileInspection,
  FileItemResult,
  FileProgress,
} from "@kiteline/shared/protocol";
import { ApiError, apiError, cancelRequest, rpc } from "../lib/api";
import { Button } from "../components/ui/button";
import { PathField } from "./path-field";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { childPath } from "./paths";
import { formatBytes } from "./format";
import { FileTargetActions, FileTargetConflictDialog } from "./conflict-dialog";
import type { WorkspaceTarget } from "../lib/navigation";
import { useDrafts, type DraftStore } from "./drafts";
import { blockedBySave, operateFiles } from "./actions";
import { deviceFilesResource } from "./read-resource";

export interface FileAction {
  kind: "copy" | "move" | "delete";
  entries: Entry[];
}
export interface FileOperationResult extends WorkspaceTarget {
  kind: FileAction["kind"];
  items: FileItemResult[];
}

interface Row {
  entry: Entry;
  targetPath: string;
  version?: string;
  result?: FileItemResult;
  skipped?: boolean;
}

export function FileOperationDialog({
  deviceId,
  workspaceId,
  deviceName,
  workspaceName,
  action,
  folder,
  store,
  onClose,
  onResult,
}: {
  deviceId: string;
  workspaceId: string;
  deviceName: string;
  workspaceName: string;
  action: FileAction;
  folder: string;
  store: DraftStore;
  onClose: () => void;
  onResult: (items: FileItemResult[]) => void;
}): ReactElement {
  const { t } = useTranslation();

  useDrafts(store); // Re-render when save state changes the permitted file operations.

  const [rows, setRows] = useState<Row[]>(() =>
    action.entries.map((entry) => ({
      entry,
      targetPath: childPath(folder, entry.name),
    })),
  );

  const [directory, setDirectory] = useState(folder);
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [progress, setProgress] = useState<FileProgress>();
  const [error, setError] = useState<unknown>();

  const [conflict, setConflict] = useState<{
    row: Row;
    inspection: FileInspection;
  }>();

  const [conflictBusy, setConflictBusy] = useState(false);
  const current = useRef<{ id: string; controller: AbortController }>(undefined);
  const alive = useRef(true);
  const edited = useRef(false);

  useEffect(() => {
    alive.current = true;

    const update = (event: WindowEventMap["kiteline:event"]) => {
      const message = event.detail;

      if (
        message.type === "request.progress" &&
        message.deviceId === deviceId &&
        message.id === current.current?.id
      ) {
        setProgress(message);
      }
    };

    window.addEventListener("kiteline:event", update);

    return () => {
      alive.current = false;
      current.current?.controller.abort();
      window.removeEventListener("kiteline:event", update);
    };
  }, [deviceId]);

  const copyNameEntries = action.entries.filter(
    (entry) => childPath(folder, entry.name) === entry.path,
  );

  async function readCopySuggestions(io: ReadIO): Promise<void> {
    for (const entry of copyNameEntries) {
      io.signal.throwIfAborted();
      if (edited.current) {
        return;
      }

      const initial = childPath(folder, entry.name);

      try {
        const inspected = await rpc(
          deviceId,
          "files.inspect",
          { workspaceId, path: initial, suggestCopyName: true },
          io.signal,
        );

        io.commit(() => {
          if (edited.current || !inspected.suggestedName) {
            return;
          }

          const targetPath = childPath(folder, inspected.suggestedName);

          setRows((old) =>
            old.map((row) => {
              if (row.entry.path !== entry.path || row.targetPath !== initial || row.result) {
                return row;
              }

              return { ...row, targetPath };
            }),
          );
        });
      } catch (error) {
        if (io.signal.aborted) {
          throw error;
        }

        // Suggestions are optional; execution checks the actual destination.
        await io.report(error);
      }
    }
  }

  const { handle: suggestions } = useRead({
    read: readCopySuggestions,
    enabled: action.kind === "copy" && copyNameEntries.length > 0 && !edited.current,
    resource: deviceFilesResource(deviceId),
    dependencies: [action, deviceId, workspaceId, folder],
  });

  const editable = (row: Row) => !row.skipped && (!row.result || row.result.outcome === "failed");
  const pending = rows.filter(editable);

  const pendingItems: CopyItem[] = pending.map((row) => ({
    path: row.entry.path!,
    targetPath: row.targetPath,
    collision: row.version !== undefined ? "replace" : "error",
    expectedTargetVersion: row.version,
  }));

  const savingConflict = blockedBySave(store, { deviceId, workspaceId }, action.kind, pendingItems);

  function updateRow(row: Row, values: Partial<Row>): void {
    edited.current = true;
    suggestions.stop();
    setRows((old) => old.map((item) => (item === row ? { ...item, ...values } : item)));
  }

  async function run(): Promise<void> {
    if (!pending.length || busy) {
      return;
    }

    const finish = readController.beginWrite(deviceFilesResource(deviceId));
    const request = { id: newId(), controller: new AbortController() };

    current.current = request;
    setBusy(true);
    setCancelling(false);
    setError(undefined);
    setRows((old) => old.map((row) => (editable(row) ? { ...row, result: undefined } : row)));
    setProgress({ phase: "queued" });
    try {
      const result = await operateFiles(
        store,
        { deviceId, workspaceId },
        action.kind,
        pendingItems,
        { id: request.id, signal: request.controller.signal },
      );

      if (!alive.current) {
        return;
      }

      setRows((old) =>
        old.map((row) => {
          const item = result.items.find((item) => item.path === row.entry.path);

          return item ? { ...row, result: item } : row;
        }),
      );

      onResult(result.items);
      setError(result.error);

      const allSucceeded = rows.every((row) => {
        const item = result.items.find((entry) => entry.path === row.entry.path);

        return (item ?? row.result)?.outcome === "succeeded";
      });

      if (!result.error && allSucceeded) {
        onClose();
      }
    } finally {
      if (current.current === request) {
        current.current = undefined;
      }

      setBusy(false);
      setCancelling(false);
      void finish();
    }
  }

  async function inspect(row: Row): Promise<void> {
    edited.current = true;
    suggestions.stop();
    setConflictBusy(true);
    setError(undefined);
    try {
      const inspection = await rpc(deviceId, "files.inspect", {
        workspaceId,
        path: row.targetPath,
        suggestCopyName: true,
      });

      setConflict({
        row,
        inspection,
      });
    } catch (reason) {
      setError(reason);
    } finally {
      setConflictBusy(false);
    }
  }

  const itemResults =
    error instanceof ApiError &&
    typeof error.result === "object" &&
    error.result !== null &&
    "items" in error.result &&
    Array.isArray(error.result.items);

  let Icon: typeof Copy;

  if (action.kind === "copy") {
    Icon = Copy;
  } else if (action.kind === "move") {
    Icon = FolderInput;
  } else {
    Icon = Trash2;
  }

  return (
    <>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open && !busy) {
            onClose();
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {t(
                ($) => {
                  if (action.kind === "copy") {
                    return $.files.copyCount;
                  }

                  if (action.kind === "move") {
                    return $.files.moveCount;
                  }

                  return $.files.deleteCount;
                },
                { count: rows.length },
              )}
            </DialogTitle>
            <p className="mt-1 break-words text-xs text-muted-foreground">
              {deviceName} / {workspaceName} / {folder}
            </p>
          </DialogHeader>
          {savingConflict && (
            <p role="status" className="px-4 text-sm">
              {t(($) => $.files.saving)}
            </p>
          )}
          <div className="scroll-area min-h-0 space-y-3 overflow-auto p-4">
            {action.kind === "delete" ? (
              !rows.some((row) => row.result) && (
                <p className="text-sm">{t(($) => $.files.deleteSelected)}</p>
              )
            ) : (
              <label className="block space-y-1 text-sm">
                <span>{t(($) => $.files.targetDirectory)}</span>
                <PathField
                  aria-label={t(($) => $.files.targetDirectory)}
                  rows={1}
                  value={directory}
                  disabled={busy || conflictBusy}
                  onChange={(event) => {
                    const path = event.target.value;

                    edited.current = true;
                    suggestions.stop();
                    setDirectory(path);

                    setRows((old) =>
                      old.map((row) =>
                        editable(row)
                          ? {
                              ...row,
                              targetPath: childPath(path || ".", row.entry.name),
                              version: undefined,
                            }
                          : row,
                      ),
                    );
                  }}
                />
              </label>
            )}
            {rows.map((row) => (
              <div
                key={row.entry.path}
                className="space-y-2 border-b border-border py-2 last:border-b-0"
              >
                <p className="break-all whitespace-pre-wrap text-sm">{row.entry.path}</p>
                {action.kind !== "delete" && (
                  <PathField
                    aria-label={t(($) => $.files.targetNamed, {
                      path: row.entry.path ?? row.entry.name,
                    })}
                    rows={1}
                    value={row.targetPath}
                    disabled={busy || conflictBusy || !editable(row)}
                    onChange={(event) =>
                      updateRow(row, {
                        targetPath: event.target.value,
                        version: undefined,
                      })
                    }
                  />
                )}
                {row.result && <FileResult result={row.result} />}
                {row.skipped && (
                  <p className="text-xs text-muted-foreground">{t(($) => $.common.skipped)}</p>
                )}
                {editable(row) && action.kind !== "delete" && (
                  <FileTargetActions
                    busy={busy}
                    checking={conflictBusy}
                    replaceConfirmed={row.version !== undefined}
                    onInspect={() => void inspect(row)}
                    onSkip={() => updateRow(row, { skipped: true })}
                  />
                )}
              </div>
            ))}
            {progress && busy && (
              <div role="status" className="space-y-1 text-xs text-muted-foreground">
                <p>
                  {progress.phase === "queued"
                    ? t(($) => $.common.queued)
                    : t(($) => $.files.completedItems, { count: progress.completedItems ?? 0 })}
                  {!!progress.bytes && ` · ${formatBytes(progress.bytes)}`}
                </p>
                <p className="truncate">{progress.currentPath}</p>
              </div>
            )}
            {!!error && !itemResults && (
              <div role="alert" className="break-words text-sm text-destructive">
                <ErrorNotice error={error} />
              </div>
            )}
          </div>
          <DialogFooter>
            {busy ? (
              <Button
                variant="outline"
                disabled={cancelling}
                onClick={() => {
                  const request = current.current;

                  if (!request) {
                    return;
                  }

                  setCancelling(true);

                  void cancelRequest(deviceId, request.id).catch((reason: unknown) => {
                    setError(reason);
                    setCancelling(false);
                  });
                }}
              >
                {cancelling ? t(($) => $.common.cancelling) : t(($) => $.common.cancelOperation)}
              </Button>
            ) : (
              <Button variant="outline" onClick={onClose}>
                {t(($) => $.common.close)}
              </Button>
            )}
            {!busy && !!pending.length && (
              <Button
                variant={action.kind === "delete" ? "destructive" : "default"}
                disabled={conflictBusy || savingConflict}
                onClick={() => void run()}
              >
                <Icon />
                {rows.some((row) => row.result)
                  ? t(($) => $.files.retryIncomplete)
                  : t(($) => $.common[action.kind])}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {conflict && (
        <FileTargetConflictDialog
          target={conflict.row.targetPath}
          inspection={conflict.inspection}
          directory={conflict.row.entry.kind === "directory"}
          onClose={() => setConflict(undefined)}
          onChoose={(targetPath, version) => {
            updateRow(conflict.row, {
              targetPath,
              version,
            });

            setConflict(undefined);
          }}
        />
      )}
    </>
  );
}

function FileResult({ result }: { result: FileItemResult }): ReactNode {
  const { t } = useTranslation();
  const unknown = result.outcome === "unknown";
  const hasDiagnostics = !!result.error || !!result.failures?.length;

  const label =
    unknown && hasDiagnostics ? t(($) => $.errors.unknown) : t(($) => $.files[result.outcome]);

  const diagnostic =
    result.error && !result.failures?.length ? apiError(result.error, result.outcome) : undefined;

  return (
    <div className="space-y-1 text-xs">
      <p className={result.outcome === "succeeded" ? "text-muted-foreground" : "text-destructive"}>
        {label}
      </p>
      {!!result.completedItems && (
        <p>{t(($) => $.files.completedItems, { count: result.completedItems })}</p>
      )}
      {diagnostic &&
        (unknown ? <ErrorDetails error={diagnostic} /> : <ErrorNotice error={diagnostic} />)}
      {result.failures?.map((failure, index) => (
        <div key={index} className="break-all text-muted-foreground">
          {failure.path}: <ErrorNotice error={apiError(failure.error, "failed")} />
        </div>
      ))}
      {result.truncated && <p>{t(($) => $.files.errorsOmitted)}</p>}
    </div>
  );
}
