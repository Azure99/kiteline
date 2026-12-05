import { fileDownloadPath, versionedPath } from "@kiteline/shared/protocol/client";
import type {
  FileMeta,
  FileReadPurpose,
  FileTarget,
  Reply,
  SavedFile,
  UploadedFile,
} from "@kiteline/shared/protocol";
import { decodeText } from "@kiteline/shared/protocol/text";
import { ApiError, apiError, cancelChannel, fileChannel, request } from "../lib/api";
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
async function release(id: string) {
  await cancelChannel(id).catch(() => {});
}
function fileWriteResult(value: unknown, status = 200): UploadedFile {
  const reply = value as Reply<UploadedFile> | null;
  if (reply && typeof reply === "object") {
    if (
      reply.outcome === "succeeded" &&
      typeof reply.result?.path === "string" &&
      typeof reply.result.size === "number"
    )
      return reply.result;
    const error = "error" in reply ? reply.error : undefined;
    if (
      (status < 200 ||
        status >= 300 ||
        reply.outcome === "failed" ||
        reply.outcome === "partial" ||
        reply.outcome === "unknown") &&
      typeof error?.code === "string" &&
      typeof error.message === "string"
    ) {
      throw apiError(error, reply.outcome, reply.result);
    }
  }
  throw new Error("The file write result is incomplete");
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
    if (message.type === "channel.failed" && message.channelId === ready.channelId)
      stop(apiError(message.error, message.outcome));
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
    if (bytes.length !== ready.meta.size) throw new Error("File transfer is incomplete");
    return { bytes, meta: ready.meta };
  } catch (error) {
    void release(ready.channelId);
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
    return await request(
      `/api/channels/${ready.channelId}/content`,
      {
        method: "PUT",
        body: new Blob([bytes as Uint8Array<ArrayBuffer>]),
        headers: { "content-type": "application/octet-stream" },
        signal,
      },
      async (response) => {
        const result = fileWriteResult(await response.json()) as SavedFile;
        if (typeof result.revision !== "string") throw new Error("The save result is incomplete");
        return result;
      },
    );
  } catch (error) {
    void release(ready.channelId);
    throw error;
  }
}

export function downloadFile(target: FileTarget) {
  if (!webCompatible()) return;
  const link = document.createElement("a");
  link.href = versionedPath(fileDownloadPath(target));
  link.download = target.path.split("/").at(-1)!;
  document.body.append(link);
  link.click();
  link.remove();
}

export async function uploadFile(
  target: FileTarget,
  file: File,
  version: string | undefined,
  signal: AbortSignal,
  onProgress: (sent: number) => void,
  onReady: (cancel: () => Promise<unknown>) => void,
): Promise<UploadedFile> {
  const ready = await fileChannel(
    target,
    "file.write",
    {
      purpose: "upload",
      size: file.size,
      createOnly: version === undefined,
      expectedTargetVersion: version,
    },
    signal,
  );
  try {
    return await new Promise<UploadedFile>((resolve, reject) => {
      const request = new XMLHttpRequest();
      let cancelled = false;
      const cancel = () => {
        cancelled = true;
        void release(ready.channelId);
      };
      signal.addEventListener("abort", cancel, { once: true });
      const cleanup = () => signal.removeEventListener("abort", cancel);
      request.open("PUT", versionedPath(`/api/channels/${ready.channelId}/content`));
      request.responseType = "json";
      request.upload.onprogress = (event) => onProgress(event.loaded);
      request.onload = () => {
        cleanup();
        observeServerVersion(request.getResponseHeader("x-kiteline-version"));
        if (request.status === 401) window.dispatchEvent(new Event("kiteline:unauthenticated"));
        try {
          resolve(fileWriteResult(request.response, request.status));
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
              : new ApiError("io_error", "The upload result is unconfirmed", "unknown"),
          );
        }
      };
      request.onerror = () => {
        cleanup();
        reject(new ApiError("io_error", "The upload result is unconfirmed", "unknown"));
      };
      request.send(file);
      onReady(() => {
        cancelled = true;
        return cancelChannel(ready.channelId);
      });
      if (signal.aborted) cancel();
    });
  } catch (error) {
    void release(ready.channelId);
    throw error;
  }
}
