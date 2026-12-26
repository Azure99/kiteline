import { readController, type ReadIO } from "../lib/read-controller";
import { useRead } from "../lib/use-read";
import { newId } from "../lib/id";
import { ErrorDetails, ErrorNotice } from "../components/error-notice";
import { useTranslation } from "react-i18next";
import { useEffect, useRef, useState, type ReactNode, type ReactElement } from "react";
import { Copy, FolderInput, Trash2 } from "lucide-react";
import type {
  CopyItem,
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
import type { SelectedEntry } from "./selection";
import { FileTargetActions, FileTargetConflictDialog } from "./conflict-dialog";
import type { WorkspaceTarget } from "../lib/navigation";
import { useDrafts, type DraftStore } from "./drafts";
import { blockedBySave, operateFiles } from "./actions";
import { deviceFilesResource } from "./read-resource";

export interface FileAction {
  kind: "copy" | "move" | "delete";
  entries: SelectedEntry[];
}

export interface FileOperationResult extends WorkspaceTarget {
  kind: FileAction["kind"];
  items: FileItemResult[];
}

interface Row {
  entry: SelectedEntry;
  targetPath: string;
  targetVersion?: string;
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
  const current = useRef<string>(undefined);
  const alive = useRef(true);
  const edited = useRef(false);

  useEffect(() => {
    alive.current = true;

    const update = (event: WindowEventMap["kiteline:event"]) => {
      const message = event.detail;

      if (
        message.type === "request.progress" &&
        message.deviceId === deviceId &&
        message.id === current.current
      ) {
        setProgress(message);
      }
    };

    window.addEventListener("kiteline:event", update);

    return () => {
      alive.current = false;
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

  function editable(row: Row): boolean {
    const code = row.result?.error?.code;

    if (row.skipped || code === "source_changed" || code === "directory_not_empty") {
      return false;
    }

    return !row.result || row.result.outcome === "failed";
  }

  const pending = rows.filter(editable);

  const deleteQuestion = pending.some((row) => row.entry.kind === "directory")
    ? t(($) => $.files.deleteWithContents)
    : t(($) => $.files.deleteSelected);

  const pendingItems: CopyItem[] = pending.map((row) => ({
    source: { path: row.entry.path, version: row.entry.version },
    targetPath: row.targetPath,
    collision: row.targetVersion !== undefined ? "replace" : "error",
    expectedTargetVersion: row.targetVersion,
  }));

  const savingConflict = blockedBySave(store, { deviceId, workspaceId }, action.kind, pendingItems);

  function updateRow(row: Row, values: Partial<Row>): void {
    edited.current = true;
    suggestions.stop();

    setRows((old) =>
      old.map((item) => (item === row ? { ...item, ...values, result: undefined } : item)),
    );
  }

  async function run(): Promise<void> {
    if (!pending.length || busy) {
      return;
    }

    const finish = readController.beginWrite(deviceFilesResource(deviceId));
    const request = newId();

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
        { id: request },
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

      if (rows.length === 1 && !result.error) {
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
    setProgress(undefined);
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

  const batchError = error instanceof ApiError ? error : undefined;
  const result = batchError?.result;

  const itemResults =
    result !== null &&
    typeof result === "object" &&
    "items" in result &&
    Array.isArray(result.items);

  const interrupted = !itemResults && batchError?.outcome === "unknown";
  const details = interrupted ? batchError?.details : undefined;
  let completedItems: number | undefined = progress?.completedItems;

  if (details && typeof details === "object" && "completedItems" in details) {
    if (typeof details.completedItems === "number") {
      completedItems = details.completedItems;
    }
  }

  const showProgress = busy || (interrupted && !!completedItems);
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
          {showProgress && (
            <div role="status" className="space-y-1 px-4 text-xs text-muted-foreground">
              <p>
                {busy && progress?.phase === "queued"
                  ? t(($) => $.common.queued)
                  : t(($) => $.files.completedItems, { count: completedItems ?? 0 })}
              </p>
              {busy && <p className="truncate">{progress?.currentPath}</p>}
            </div>
          )}
          <div className="scroll-area min-h-0 space-y-3 overflow-auto p-4">
            {action.kind === "delete" ? (
              !busy && pending.length > 0 && <p className="text-sm">{deleteQuestion}</p>
            ) : (
              <label className="block space-y-1 text-sm">
                <span>{t(($) => $.files.targetDirectory)}</span>
                <PathField
                  aria-label={t(($) => $.files.targetDirectory)}
                  rows={1}
                  value={directory}
                  disabled={busy || conflictBusy || pending.length === 0}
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
                              targetVersion: undefined,
                              result: undefined,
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
                      path: row.entry.path,
                    })}
                    rows={1}
                    value={row.targetPath}
                    disabled={busy || conflictBusy || !editable(row)}
                    onChange={(event) =>
                      updateRow(row, {
                        targetPath: event.target.value,
                        targetVersion: undefined,
                      })
                    }
                  />
                )}
                {row.result && <FileResult result={row.result} kind={action.kind} />}
                {row.skipped && (
                  <p className="text-xs text-muted-foreground">{t(($) => $.common.skipped)}</p>
                )}
                {editable(row) && action.kind !== "delete" && (
                  <FileTargetActions
                    busy={busy}
                    checking={conflictBusy}
                    replaceConfirmed={row.targetVersion !== undefined}
                    onInspect={() => void inspect(row)}
                    onSkip={() => updateRow(row, { skipped: true })}
                  />
                )}
              </div>
            ))}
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

                  void cancelRequest(deviceId, request).catch((reason: unknown) => {
                    setError(reason);
                    setCancelling(false);
                  });
                }}
              >
                {cancelling ? t(($) => $.common.cancelling) : t(($) => $.files.stopRemaining)}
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
          onChoose={(targetPath, targetVersion) => {
            updateRow(conflict.row, {
              targetPath,
              targetVersion,
            });

            setConflict(undefined);
          }}
        />
      )}
    </>
  );
}

function FileResult({
  result,
  kind,
}: {
  result: FileItemResult;
  kind: FileAction["kind"];
}): ReactNode {
  const { t } = useTranslation();
  const diagnostic = result.error ? apiError(result.error, result.outcome) : undefined;

  if (result.outcome === "unknown") {
    return (
      <div className="text-xs text-destructive">
        {t(($) => $.files.operationUnconfirmed)}
        {diagnostic && <ErrorDetails error={diagnostic} />}
      </div>
    );
  }

  if (result.outcome === "partial") {
    return (
      <div className="text-xs text-destructive">
        {diagnostic ? <ErrorNotice error={diagnostic} /> : t(($) => $.files.partial)}
        {diagnostic?.code !== "directory_not_empty" && (
          <p>
            {kind === "delete" ? t(($) => $.files.checkRemaining) : t(($) => $.files.checkCopy)}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-1 text-xs">
      <p className={result.outcome === "succeeded" ? "text-muted-foreground" : "text-destructive"}>
        {t(($) => $.files[result.outcome])}
      </p>
      {diagnostic && <ErrorNotice error={diagnostic} />}
    </div>
  );
}
