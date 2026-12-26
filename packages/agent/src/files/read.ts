import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { imageSize } from "image-size";
import { PNG } from "image-size/types/png";
import { JPG } from "image-size/types/jpg";
import { GIF } from "image-size/types/gif";
import { WEBP } from "image-size/types/webp";
import { AppError, limits, type FileMeta, type FileReadPurpose } from "@kiteline/shared/protocol";
import { decodeText, encodeText } from "@kiteline/shared/protocol/text";
import type { AgentConfig } from "../config.js";
import { logicalPath, realPath, sameObject } from "./paths.js";

export interface FileRead {
  meta: FileMeta;
  read(position: number, size: number): Promise<Buffer>;
  close(): Promise<void>;
  finish(): Promise<void>;
}

export async function readWorkspaceFile(
  root: string,
  path: string,
  purpose: FileReadPurpose,
  capacity: AgentConfig["limits"],
  signal: AbortSignal,
): Promise<FileRead> {
  path = await logicalPath(root, path, { signal });
  const result = await readFile(join(root, path), purpose, capacity, signal);

  result.meta.targetPath = path;

  return result;
}

async function readFile(
  path: string,
  purpose: FileReadPurpose,
  capacity: AgentConfig["limits"],
  signal: AbortSignal,
): Promise<FileRead> {
  const resolvedPath = await realPath(path);
  const handle = await open(resolvedPath, constants.O_RDONLY | constants.O_NONBLOCK);
  let closing: Promise<void> | undefined;

  const close = async () => {
    closing ??= handle.close();
    await closing;
  };

  try {
    signal.throwIfAborted();
    const info = await handle.stat({ bigint: true });

    if (!info.isFile()) {
      throw new AppError("unsupported", "Only regular files can be read");
    }

    const size = Number(info.size);

    if (!Number.isSafeInteger(size)) {
      throw new AppError("limit_exceeded", "File is too large");
    }

    let resolvedPurpose: "text" | "image" | "download";

    if (purpose === "open") {
      const header = await readExact(handle, Math.min(size, 32), signal);

      try {
        resolvedPurpose = [PNG, JPG, GIF, WEBP].some((type) => type.validate(header))
          ? "image"
          : "text";
      } catch {
        throw new AppError("unsupported", "Image format is corrupt or unsupported");
      }
    } else {
      resolvedPurpose = purpose;
    }

    const { maxBytes, message } = {
      text: { maxBytes: capacity.editorBytes, message: "File exceeds the text editing size limit" },
      image: { maxBytes: capacity.imageBytes, message: "Image exceeds the preview size limit" },
      download: {
        maxBytes: capacity.transferBytes,
        message: "File exceeds the transfer size limit",
      },
    }[resolvedPurpose];

    if (size > maxBytes) {
      throw new AppError("limit_exceeded", message);
    }

    const filename = basename(path);
    let meta: FileMeta;
    let textTargetId: string | undefined;
    let bytes: Buffer | undefined;

    if (resolvedPurpose === "text") {
      textTargetId = await readTextTargetId(resolvedPath);

      bytes = await readExact(handle, size, signal);
      const { text, format } = decodeText(bytes);

      // text.ts normalizes CRLF/CR to LF; only mixed text saved as CRLF can grow in bytes.
      if (
        format.mixedLineEndings &&
        format.lineEnding === "crlf" &&
        encodeText(text, format).length > capacity.editorBytes
      ) {
        throw new AppError(
          "limit_exceeded",
          "Content encoded with the saved line ending format exceeds the editing size limit",
        );
      }

      meta = {
        size,
        filename,
        contentType: "text/plain; charset=utf-8",
        resolvedPath,
        mode: Number(info.mode & 0o777n),
        revision: revisionOf(textTargetId, info.dev, bytes),
        ...format,
      };
    } else if (resolvedPurpose === "image") {
      bytes = await readExact(handle, size, signal);
      let dimensions;

      try {
        dimensions = imageSize(bytes);
      } catch {
        throw new AppError("unsupported", "Image format is corrupt or unsupported");
      }

      const { type, width, height } = dimensions;

      const mime = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif" }[
        type ?? ""
      ];

      if (!mime || !width || !height) {
        throw new AppError("unsupported", "Only PNG, JPEG, WebP, and GIF images are supported");
      }

      if (width * height > capacity.imagePixels) {
        throw new AppError("limit_exceeded", "Image dimensions exceed the preview limit");
      }

      meta = { size, filename, contentType: mime, width, height };
    } else {
      meta = { size, filename, contentType: "application/octet-stream" };
    }

    if (bytes) {
      if (await checkIfFileChangedDuringRead(resolvedPath, info, textTargetId)) {
        throw new AppError("conflict", "File changed while being read; try again");
      }

      await close();
    }

    const finish = async () => {
      try {
        signal.throwIfAborted();
      } finally {
        await close();
      }
    };

    // Close before ready because the server can complete an empty response without receiving data.
    if (!size) {
      await finish();
    }

    return {
      meta,
      read: async (position, length) =>
        bytes
          ? bytes.subarray(position, position + length)
          : readExact(handle, length, signal, position),
      finish: size ? finish : async () => {},
      close,
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

export async function checkIfFileChangedDuringRead(
  resolvedPath: string,
  opened: BigIntStats,
  textTargetId: string | undefined,
): Promise<boolean> {
  const current = await lstat(resolvedPath, { bigint: true });

  if (!sameObject(opened, current)) {
    return true;
  }

  if (current.size !== opened.size || current.mtimeNs !== opened.mtimeNs) {
    return true;
  }

  // A directory can move away and back while the same file handle stays open.
  return textTargetId !== undefined && textTargetId !== (await readTextTargetId(resolvedPath));
}

export async function readExact(
  handle: FileHandle,
  size: number,
  signal: AbortSignal,
  position = 0,
) {
  const result = Buffer.alloc(size);
  let offset = 0;

  while (offset < size) {
    signal.throwIfAborted();

    const { bytesRead } = await handle.read(
      result,
      offset,
      Math.min(size - offset, limits.dataChunkBytes),
      position + offset,
    );

    if (!bytesRead) {
      throw new AppError("io_error", "File read is incomplete");
    }

    offset += bytesRead;
  }

  return result;
}

export async function readTextTargetId(
  resolvedPath: string,
  parentInfo?: BigIntStats,
): Promise<string> {
  // Atomic saves replace the file. Directory timestamps can change even on a sibling write.
  const parent = parentInfo ?? (await stat(dirname(resolvedPath), { bigint: true }));

  return createHash("sha256")
    .update([resolvedPath, parent.dev, parent.ino].join("\0"))
    .digest("base64url");
}

export function revisionOf(textTargetId: string, dev: bigint, content: Buffer): string {
  return revisionDigest(textTargetId, dev, createHash("sha256").update(content).digest());
}

export function revisionDigest(textTargetId: string, dev: bigint, digest: Buffer): string {
  return createHash("sha256")
    .update(textTargetId)
    .update("\0")
    .update(String(dev))
    .update("\0")
    .update(digest)
    .digest("hex");
}
