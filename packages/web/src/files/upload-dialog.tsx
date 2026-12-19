import { ErrorDetails, ErrorNotice } from "../components/error-notice";
import { useTranslation } from "react-i18next";
import { useRef, useState, type ReactNode } from "react";
import { Upload } from "lucide-react";
import type { FileInspection } from "@kiteline/shared/protocol";
import { Button } from "../components/ui/button";
import { PathField } from "./path-field";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { ApiError, rpc } from "../lib/api";
import { FileTargetActions, FileTargetConflictDialog } from "./conflict-dialog";
import { uploadSummary, type UploadBatch, type UploadRow, type Uploads } from "./uploads";
import { attachmentErrorMessage, attachmentResultLabel } from "./attachment-status";
import { formatBytes } from "./format";

export function UploadDialog({
  batch,
  uploads,
  open,
}: {
  batch: UploadBatch;
  uploads: Uploads;
  open: boolean;
}): ReactNode {
  const { t } = useTranslation();
  const { id, deviceId, workspaceId, label, rows, busy, cancelled, source } = batch;
  const attachment = source.purpose === "attachment";
  const popup = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement>(undefined);
  const summary = uploadSummary(batch);
  const attachmentLabel = attachment ? attachmentResultLabel(t, summary) : undefined;
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<unknown>();
  const [conflict, setConflict] = useState<{ row: UploadRow; inspection: FileInspection }>();

  const editable = (row: UploadRow): boolean =>
    row.status === "pending" || row.status === "failed" || row.status === "cancelled";

  const showUploadButton: boolean = !busy && rows.some(editable);

  function renderUploadError(row: UploadRow): ReactNode {
    const message: string | undefined = attachment
      ? attachmentErrorMessage(t, { row, showRetry: showUploadButton })
      : undefined;

    if (message === undefined) {
      return <ErrorNotice error={row.error} />;
    }

    return (
      <>
        {message}
        {row.error instanceof ApiError ? (
          <ErrorDetails error={row.error} />
        ) : (
          <details className="mt-1">
            <summary className="cursor-pointer">{t(($) => $.common.details)}</summary>
            {String(row.error)}
          </details>
        )}
      </>
    );
  }

  const update = (rowId: number, values: Partial<UploadRow>): void => {
    uploads.updateRow(id, rowId, values);
  };

  async function inspect(row: UploadRow) {
    setChecking(true);
    setError(undefined);
    try {
      const inspection = await rpc(deviceId, "files.inspect", {
        workspaceId,
        path: row.path,
        suggestCopyName: true,
      });

      setConflict({ row, inspection });
    } catch (reason) {
      setError(reason);
    } finally {
      setChecking(false);
    }
  }

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(open) => {
          if (!open) {
            uploads.hide(id);
          }
        }}
      >
        <DialogContent
          ref={popup}
          tabIndex={-1}
          initialFocus={
            batch.prompt
              ? () => {
                  const previous = document.activeElement;

                  returnFocus.current = previous instanceof HTMLElement ? previous : document.body;

                  return popup.current;
                }
              : undefined
          }
          finalFocus={() => {
            const previous = returnFocus.current;

            returnFocus.current = undefined;
            if (!previous) {
              return true;
            }

            if (previous.isConnected && previous !== document.body) {
              previous.focus({ preventScroll: true });

              return false;
            }

            // The default fallback can select a control focused before the page body.
            const active = document.activeElement;

            if (active instanceof HTMLElement && popup.current?.contains(active)) {
              active.blur();
            }

            return false;
          }}
          closeLabel={attachment ? t(($) => $.common.collapse) : undefined}
        >
          <DialogHeader>
            <DialogTitle>
              {attachmentLabel ??
                t(($) => (attachment ? $.files.attachmentCount : $.files.uploadCount), {
                  count: rows.length,
                })}
            </DialogTitle>
          </DialogHeader>
          <div className="scroll-area min-h-0 space-y-3 overflow-auto p-4">
            <p className="break-all text-sm">{label}</p>
            {rows.map((row) => (
              <div key={row.id} className="space-y-2 border-b border-border py-2 last:border-0">
                <p className="break-all text-sm">
                  {row.file.name}{" "}
                  <span className="text-xs text-muted-foreground">
                    {formatBytes(row.file.size)}
                  </span>
                </p>
                {!attachment && (
                  <PathField
                    aria-label={t(($) => $.files.uploadTarget, { name: row.file.name })}
                    rows={1}
                    value={row.path}
                    disabled={busy || checking || !editable(row)}
                    onChange={(event) =>
                      update(row.id, {
                        path: event.target.value,
                        version: undefined,
                        error: undefined,
                      })
                    }
                  />
                )}
                {row.status === "sending" && (
                  <div role="status" className="space-y-1 text-xs text-muted-foreground">
                    <progress
                      className="h-1.5 w-full accent-primary"
                      max={row.file.size || 1}
                      value={row.sent}
                    />
                    <p>
                      {row.sent < row.file.size
                        ? `${formatBytes(row.sent)} / ${formatBytes(row.file.size)}`
                        : t(($) => $.files.awaitingUpload)}
                    </p>
                  </div>
                )}
                {row.status === "succeeded" && (
                  <p className="text-xs text-muted-foreground">{t(($) => $.files.uploaded)}</p>
                )}
                {row.status === "cancelled" && (
                  <p className="text-xs text-muted-foreground">{t(($) => $.common.cancelled)}</p>
                )}
                {cancelled && row.status === "pending" && (
                  <p className="text-xs text-muted-foreground">{t(($) => $.files.notUploaded)}</p>
                )}
                {row.status === "skipped" && (
                  <p className="text-xs text-muted-foreground">{t(($) => $.common.skipped)}</p>
                )}
                {!!row.error && (
                  <div
                    role={batch.prompt ? undefined : "alert"}
                    className="break-words text-xs text-destructive"
                  >
                    {renderUploadError(row)}
                  </div>
                )}
                {!attachment && editable(row) && (
                  <FileTargetActions
                    busy={busy}
                    checking={checking}
                    replaceConfirmed={row.version !== undefined}
                    onInspect={() => void inspect(row)}
                    onSkip={() => update(row.id, { status: "skipped" })}
                  />
                )}
              </div>
            ))}
            {!!error && (
              <div role="alert" className="break-words text-sm text-destructive">
                <ErrorNotice error={error} />
              </div>
            )}
          </div>
          <DialogFooter>
            {busy ? (
              <>
                <Button variant="outline" onClick={() => uploads.hide(id)}>
                  {t(($) => $.common.collapse)}
                </Button>
                <Button
                  variant="outline"
                  disabled={cancelled}
                  onClick={() => {
                    popup.current?.focus({ preventScroll: true });
                    void uploads.cancel(id);
                  }}
                >
                  {cancelled ? t(($) => $.common.cancelling) : t(($) => $.files.cancelUpload)}
                </Button>
              </>
            ) : (
              <Button variant="outline" onClick={() => uploads.close(id)}>
                {t(($) => (attachment ? $.files.discardBatch : $.common.close))}
              </Button>
            )}
            {showUploadButton && (
              <Button disabled={checking} onClick={() => void uploads.run(id)}>
                <Upload />
                {t(($) => (attachment ? $.common.retry : $.common.upload))}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {conflict && open && (
        <FileTargetConflictDialog
          target={conflict.row.path}
          inspection={conflict.inspection}
          onClose={() => setConflict(undefined)}
          onChoose={(path, version) => {
            update(conflict.row.id, { path, version, error: undefined });
            setConflict(undefined);
          }}
        />
      )}
    </>
  );
}
