import {
  fileDownloadPath,
  fileWriteReply,
  noOperationResult,
  versionedPath,
} from "@kiteline/shared/protocol/client";
import type {
  FileMeta,
  FileReadPurpose,
  FileTarget,
  SavedFile,
  UploadedFile,
} from "@kiteline/shared/protocol";
import { decodeText } from "@kiteline/shared/protocol/text";
import {
  ApiError,
  apiError,
  cancelChannel,
  fileChannel,
  openChannel,
  request,
  responseError,
  recoverWrite,
} from "../lib/api";
import { observeServerVersion, webCompatible } from "../lib/release";

export type { FileTarget } from "@kiteline/shared/protocol";
export interface DiskText {
  target: FileTarget;
  meta: FileMeta;
  text: string;
  raw: string;
}
export interface DiskImage {
  blob: Blob;
  meta: FileMeta;
}

async function cancelTransfer(id: string) {
  await cancelChannel(id).catch(() => {});
}

async function readContentBytes(
  target: FileTarget,
  purpose: Extract<FileReadPurpose, "open" | "text">,
  signal: AbortSignal,
) {
  const ready = await fileChannel(target, "file.read", { purpose }, signal);
  const controller = new AbortController();
  let stop!: (error: unknown) => void;
  const aborted = () => stop(new DOMException("The operation was aborted", "AbortError"));

  const failed = (event: WindowEventMap["kiteline:event"]) => {
    const message = event.detail;

    if (message.type === "channel.failed" && message.channelId === ready.channelId) {
      stop(apiError(message.error, message.outcome));
    }
  };

  try {
    const bytes = await new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
      stop = (error) => {
        // Settle first so the HTTP AbortError cannot replace the channel diagnostic.
        reject(error);
        controller.abort();
      };

      window.addEventListener("kiteline:event", failed);
      signal.addEventListener("abort", aborted, { once: true });
      if (signal.aborted) {
        aborted();

        return;
      }

      void request(
        `/api/channels/${ready.channelId}/content`,
        { signal: controller.signal },
        async (response) => new Uint8Array(await response.arrayBuffer()),
      ).then(resolve, reject);
    });

    if (bytes.length !== ready.meta.size) {
      throw new Error("File transfer is incomplete");
    }

    return { bytes, meta: ready.meta };
  } catch (error) {
    void cancelTransfer(ready.channelId);
    throw error;
  } finally {
    window.removeEventListener("kiteline:event", failed);
    signal.removeEventListener("abort", aborted);
  }
}

function diskText(target: FileTarget, bytes: Uint8Array, meta: FileMeta): DiskText {
  const { text, raw } = decodeText(bytes);

  return {
    target: { ...target, path: meta.targetPath! },
    meta,
    text,
    raw,
  };
}

export async function readText(target: FileTarget, signal: AbortSignal) {
  const { bytes, meta } = await readContentBytes(target, "text", signal);

  return diskText(target, bytes, meta);
}

export async function readContent(
  target: FileTarget,
  signal: AbortSignal,
): Promise<{ kind: "text"; value: DiskText } | { kind: "image"; value: DiskImage }> {
  const { bytes, meta } = await readContentBytes(target, "open", signal);

  return meta.contentType.startsWith("image/")
    ? { kind: "image", value: { blob: new Blob([bytes], { type: meta.contentType }), meta } }
    : { kind: "text", value: diskText(target, bytes, meta) };
}

export async function writeText(
  target: FileTarget,
  bytes: Uint8Array,
  expectedRevision: string | undefined,
  signal: AbortSignal,
  prepared: (path: string) => void,
): Promise<SavedFile> {
  const ready = await fileChannel(
    target,
    "file.write",
    {
      purpose: "save",
      size: bytes.length,
      expectedRevision,
      createOnly: expectedRevision === undefined,
    },
    signal,
  );

  try {
    prepared(ready.meta.targetPath!);
  } catch (error) {
    void cancelTransfer(ready.channelId);
    throw error;
  }

  const id = ready.channelId;
  const readSavedFile = (reply: unknown): SavedFile => fileWriteReply(reply, "save");

  const cancel = (): void => {
    void cancelTransfer(id);
  };

  signal.addEventListener("abort", cancel, { once: true });
  try {
    const body = await request(
      `/api/channels/${id}/content`,
      {
        method: "PUT",
        body: new Blob([bytes as Uint8Array<ArrayBuffer>]),
        headers: { "content-type": "application/octet-stream" },
        signal,
      },
      (response) => response.json(),
    ).catch((error: unknown) =>
      recoverWrite(
        {
          deviceId: target.deviceId,
          id,
          method: "file.write",
          signal,
          checkSuccess: readSavedFile,
        },
        error,
      ),
    );

    return readSavedFile(body);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export function downloadFile(target: FileTarget) {
  if (!webCompatible()) {
    return;
  }

  const link = document.createElement("a");

  link.href = versionedPath(fileDownloadPath(target));
  link.download = target.path.split("/").at(-1)!;
  document.body.append(link);
  link.click();
  link.remove();
}

export type UploadDestination =
  | { purpose: "attachment"; deviceId: string; workspaceId: string }
  | { purpose: "upload"; target: FileTarget; version?: string };

export async function uploadFile({
  destination,
  file,
  signal,
  onProgress,
  onReady,
}: {
  destination: UploadDestination;
  file: File;
  signal: AbortSignal;
  onProgress(sent: number): void;
  onReady(cancel: () => Promise<unknown>): void;
}): Promise<UploadedFile> {
  const ready =
    destination.purpose === "attachment"
      ? await openChannel(
          destination.deviceId,
          "file.write",
          {
            purpose: "attachment",
            workspaceId: destination.workspaceId,
            name: file.name,
            size: file.size,
          },
          signal,
        )
      : await fileChannel(
          destination.target,
          "file.write",
          {
            purpose: "upload",
            size: file.size,
            createOnly: destination.version === undefined,
            expectedTargetVersion: destination.version,
          },
          signal,
        );

  if (signal.aborted) {
    void cancelTransfer(ready.channelId);
    throw new DOMException("The operation was aborted", "AbortError");
  }

  const readUpload = (reply: unknown): UploadedFile => fileWriteReply(reply, "upload");

  const body = await new Promise<unknown>((resolve, reject) => {
    const request = new XMLHttpRequest();
    let cancelled = false;

    const cancel = () => {
      cancelled = true;
      void cancelTransfer(ready.channelId);
    };

    signal.addEventListener("abort", cancel, { once: true });
    const cleanup = () => signal.removeEventListener("abort", cancel);

    request.open("PUT", versionedPath(`/api/channels/${ready.channelId}/content`));
    request.responseType = "json";
    request.upload.onprogress = (event) => onProgress(event.loaded);

    request.onload = () => {
      cleanup();
      observeServerVersion(request.getResponseHeader("x-kiteline-version"));
      try {
        if (request.status < 200 || request.status >= 300) {
          throw responseError(request.status, request.response);
        }

        resolve(request.response);
      } catch (error) {
        if (
          cancelled &&
          request.status === 404 &&
          error instanceof ApiError &&
          error.code === "not_found"
        ) {
          reject(new ApiError("cancelled", "Upload cancelled", "failed"));

          return;
        }

        reject(
          error instanceof ApiError
            ? error
            : new ApiError("io_error", noOperationResult, "unknown"),
        );
      }
    };

    request.onerror = () => {
      cleanup();
      reject(new ApiError("io_error", noOperationResult, "unknown"));
    };

    request.send(file);

    onReady(() => {
      cancelled = true;

      return cancelChannel(ready.channelId);
    });

    if (signal.aborted) {
      cancel();
    }
  }).catch((error: unknown) => {
    const deviceId =
      destination.purpose === "attachment" ? destination.deviceId : destination.target.deviceId;

    return recoverWrite(
      { deviceId, id: ready.channelId, method: "file.write", signal, checkSuccess: readUpload },
      error,
    );
  });

  return readUpload(body);
}
