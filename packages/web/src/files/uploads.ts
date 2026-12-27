import type { UploadedFile } from "@kiteline/shared/protocol";
import { ApiError } from "../lib/api";
import { isConnectionFailure } from "../lib/read-failure";
import { newId } from "../lib/id";
import { uploadFile, type UploadDestination } from "./content";
import { childPath } from "./paths";
import { readController } from "../lib/read-controller";
import { deviceFilesResource } from "./read-resource";

export interface UploadRow {
  id: number;
  file: File;
  path: string;
  version?: string;
  sent: number;
  status: "pending" | "sending" | "succeeded" | "failed" | "unknown" | "skipped" | "cancelled";
  error?: unknown;
}

export interface UploadRequest {
  deviceId: string;
  workspaceId: string;
  files: File[];
  label: string;
}

export interface ComposeUpload {
  sessionId: string;
  isComposeVisible(): boolean;
  onComplete(results: UploadedFile[]): void;
}

export type UploadSource =
  | { purpose: "attachment"; compose: ComposeUpload }
  | { purpose: "upload"; folder: string };

export interface UploadBatch extends Omit<UploadRequest, "files"> {
  id: string;
  source: UploadSource;
  rows: UploadRow[];
  busy: boolean;
  cancelled: boolean;
  prompt: boolean;
}

interface UploadSnapshot {
  batches: UploadBatch[];
  activeId?: string;
}

interface ActiveTransfer {
  controller: AbortController;
  cancel?: () => Promise<unknown>;
}

export interface UploadSummary {
  pending: number;
  failed: number;
  unknown: number;
  batch?: UploadBatch;
}

export function uploadSummary(batches: UploadBatch[]): UploadSummary {
  let pending: number = 0;
  let failed: number = 0;
  let unknown: number = 0;
  let firstProblem: UploadBatch | undefined;

  for (const batch of batches) {
    for (const row of batch.rows) {
      switch (row.status) {
        case "sending":
          pending++;
          break;
        case "pending":
          if (batch.busy && !batch.cancelled) {
            pending++;
          }

          break;
        case "failed":
          failed++;
          firstProblem ??= batch;
          break;
        case "unknown":
          unknown++;
          firstProblem ??= batch;
          break;
      }
    }
  }

  return { pending, failed, unknown, batch: firstProblem ?? batches[0] };
}

export function canUpload(row: UploadRow): boolean {
  return row.status === "pending" || row.status === "failed" || row.status === "cancelled";
}

function rowsComplete(rows: UploadRow[]): boolean {
  return rows.every((row) => row.status === "succeeded" || row.status === "skipped");
}

export class Uploads {
  private state: UploadSnapshot = { batches: [] };
  private listeners = new Set<() => void>();
  private transfers = new Map<string, ActiveTransfer>();

  constructor(private onWritten: (batch: UploadBatch, result: UploadedFile) => void) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);

    return () => void this.listeners.delete(listener);
  };

  snapshot = (): UploadSnapshot => this.state;

  private publish(state: UploadSnapshot): void {
    this.state = {
      ...state,
      activeId: state.activeId ?? state.batches.find((batch) => batch.prompt)?.id,
    };

    for (const listener of this.listeners) {
      listener();
    }
  }

  private batch(id: string): UploadBatch | undefined {
    return this.state.batches.find((batch) => batch.id === id);
  }

  private update(id: string, values: Partial<UploadBatch>): void {
    this.publish({
      ...this.state,
      batches: this.state.batches.map((batch) =>
        batch.id === id ? { ...batch, ...values } : batch,
      ),
    });
  }

  updateRow(id: string, rowId: number, values: Partial<UploadRow>): void {
    const batch = this.batch(id);

    if (!batch) {
      return;
    }

    const rows = batch.rows.map((row) => (row.id === rowId ? { ...row, ...values } : row));

    this.update(id, { rows });
    if (!batch.busy && rowsComplete(rows)) {
      this.close(id);
    }
  }

  add({ files, ...target }: UploadRequest, source: UploadSource): string {
    const id = newId();
    const folder = source.purpose === "upload" ? source.folder : ".";

    const batch: UploadBatch = {
      ...target,
      id,
      source,
      rows: files.map((file, rowId) => ({
        id: rowId,
        file,
        path: childPath(folder, file.name),
        sent: 0,
        status: "pending",
      })),
      busy: false,
      cancelled: false,
      prompt: false,
    };

    this.publish({ ...this.state, batches: [...this.state.batches, batch] });

    return id;
  }

  show(id: string): void {
    this.publish({
      batches: this.state.batches.map((batch) =>
        batch.id === id || batch.id === this.state.activeId ? { ...batch, prompt: false } : batch,
      ),
      activeId: id,
    });
  }

  hide(id: string): void {
    this.publish({
      batches: this.state.batches.map((batch) =>
        batch.id === id ? { ...batch, prompt: false } : batch,
      ),
      activeId: this.state.activeId === id ? undefined : this.state.activeId,
    });
  }

  close(id: string): void {
    this.publish({
      batches: this.state.batches.filter((batch) => batch.id !== id),
      activeId: this.state.activeId === id ? undefined : this.state.activeId,
    });
  }

  async run(id: string): Promise<void> {
    const batch = this.batch(id);

    if (!batch || batch.busy) {
      return;
    }

    const rows = batch.rows.map((row): UploadRow => {
      if (!canUpload(row)) {
        return row;
      }

      return { ...row, status: "pending", sent: 0, error: undefined };
    });

    const selected = rows.filter((row) => row.status === "pending");

    if (!selected.length) {
      return;
    }

    const finishReads = readController.beginWrite(deviceFilesResource(batch.deviceId));

    try {
      this.update(id, { rows, busy: true, cancelled: false, prompt: false });
      const completed: UploadedFile[] = [];

      for (const row of selected) {
        if (this.batch(id)?.cancelled) {
          break;
        }

        const controller = new AbortController();
        const transfer: ActiveTransfer = { controller };

        this.transfers.set(id, transfer);
        this.updateRow(id, row.id, { status: "sending", sent: 0, error: undefined });

        const destination: UploadDestination =
          batch.source.purpose === "attachment"
            ? { purpose: "attachment", deviceId: batch.deviceId, workspaceId: batch.workspaceId }
            : {
                purpose: "upload",
                target: {
                  deviceId: batch.deviceId,
                  workspaceId: batch.workspaceId,
                  path: row.path,
                },
                version: row.version,
              };

        try {
          const result = await uploadFile({
            destination,
            file: row.file,
            signal: controller.signal,
            onProgress: (sent) => this.updateRow(id, row.id, { sent }),
            onReady: (cancel) => {
              transfer.cancel = cancel;
            },
          });

          completed.push(result);
          this.updateRow(id, row.id, { status: "succeeded", path: result.path, error: undefined });
          this.onWritten(batch, result);
        } catch (error) {
          const unknownResult = error instanceof ApiError && error.outcome === "unknown";

          if (this.batch(id)?.cancelled && !unknownResult) {
            this.updateRow(id, row.id, { status: "cancelled", error: undefined });
          } else {
            this.updateRow(id, row.id, {
              status: unknownResult ? "unknown" : "failed",
              error,
            });
          }

          // Reconnection must not start another top-level file from the old batch.
          if (isConnectionFailure(error)) {
            break;
          }
        } finally {
          this.transfers.delete(id);
        }
      }

      if (batch.source.purpose === "attachment") {
        batch.source.compose.onComplete(completed);
      }

      const current = this.batch(id);

      if (!current) {
        return;
      }

      if (rowsComplete(current.rows)) {
        this.close(id);

        return;
      }

      if (current.cancelled && current.source.purpose === "attachment") {
        if (current.rows.some((row) => row.status === "unknown")) {
          this.update(id, { busy: false, prompt: false });
          this.hide(id);
        } else {
          this.close(id);
        }

        return;
      }

      const prompt =
        batch.source.purpose === "attachment" &&
        !batch.source.compose.isComposeVisible() &&
        this.state.activeId !== id;

      // A disconnect stops the batch. Count the files it never started even if
      // the user later skips the interrupted file.
      const stoppedRows: UploadRow[] = current.rows.map((row: UploadRow): UploadRow => {
        if (row.status === "pending" && !current.cancelled) {
          return { ...row, status: "failed" };
        }

        return row;
      });

      this.update(id, { busy: false, prompt, rows: stoppedRows });
    } finally {
      void finishReads();
    }
  }

  attachmentSummary(target: {
    deviceId: string;
    workspaceId: string;
    sessionId: string;
  }): UploadSummary {
    const batches = this.state.batches.filter(
      (batch) =>
        batch.source.purpose === "attachment" &&
        batch.deviceId === target.deviceId &&
        batch.workspaceId === target.workspaceId &&
        batch.source.compose.sessionId === target.sessionId &&
        !batch.cancelled,
    );

    return uploadSummary(batches);
  }

  async cancel(id: string): Promise<void> {
    this.update(id, { cancelled: true, prompt: false });
    const transfer = this.transfers.get(id);

    if (!transfer) {
      return;
    }

    try {
      if (transfer.cancel) {
        await transfer.cancel();
      } else {
        transfer.controller.abort();
      }
    } catch (error) {
      const batch = this.batch(id);
      const row = batch?.rows.find((entry) => entry.status === "sending");

      if (row) {
        this.updateRow(id, row.id, { error });
      }

      this.update(id, { cancelled: false });
    }
  }

  dispose(): void {
    this.publish({
      ...this.state,
      batches: this.state.batches.map((batch) =>
        batch.busy ? { ...batch, cancelled: true } : batch,
      ),
    });

    for (const transfer of this.transfers.values()) {
      transfer.controller.abort();
    }
  }
}
