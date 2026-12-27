import { AppError, attachmentDirectoryName, type UploadedFile } from "@kiteline/shared/protocol";
import { join, posix } from "node:path";
import type { AgentConfig } from "../config.js";
import type { MetadataStore } from "../metadata.js";
import { publishDirectory, withPublicationLock } from "./publish.js";
import { checkTarget, locateWritableTarget } from "./destination.js";
import { entryInfo, entryName, locate, logicalPath, realPath } from "./paths.js";
import { createStagedFile, publishNewFile, type StagedFile } from "./temporary.js";

const attachmentNameBytes = 255;

export interface UploadWrite {
  workspaceId: string;
  path: string;
  size: number;
  target: Awaited<ReturnType<typeof locate>>;
  collision: "error" | "replace" | "rename";
  expectedTargetVersion?: string;
  temporary: StagedFile;
}

export class BinaryFiles {
  constructor(
    private config: AgentConfig,
    private metadata: MetadataStore,
  ) {}

  async prepareAttachment(
    workspaceId: string,
    name: string,
    size: number,
    signal: AbortSignal,
  ): Promise<UploadWrite> {
    if (size > this.config.limits.transferBytes) {
      throw new AppError("limit_exceeded", "File exceeds the transfer size limit");
    }

    const root = await realPath(this.metadata.workspace(workspaceId).path, "write");
    const date = new Date();
    const year = String(date.getFullYear()).padStart(4, "0");
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const dayOfMonth = String(date.getDate()).padStart(2, "0");
    const day = `${year}-${month}-${dayOfMonth}`;
    const path: string = posix.join(attachmentDirectoryName, day, attachmentName(name));

    return withPublicationLock<UploadWrite>(async () => {
      const directory: string = await attachmentDirectory(root, attachmentDirectoryName);

      await ensureAttachmentIgnoreFile(directory);
      await attachmentDirectory(directory, day);

      const target = await locateWritableTarget(root, path);

      signal.throwIfAborted();
      const temporary = await createStagedFile(target.parent);

      return { workspaceId, path, size, target, collision: "rename", temporary };
    }, signal);
  }

  async prepare(
    workspaceId: string,
    path: string,
    size: number,
    createOnly: boolean,
    expectedTargetVersion: string | undefined,
    signal: AbortSignal,
  ): Promise<UploadWrite> {
    if (size > this.config.limits.transferBytes) {
      throw new AppError("limit_exceeded", "File exceeds the transfer size limit");
    }

    if (createOnly ? expectedTargetVersion !== undefined : !expectedTargetVersion) {
      throw new AppError("invalid_argument", "Replacement requires the confirmed target version");
    }

    const root = this.metadata.workspace(workspaceId).path;

    path = await logicalPath(root, path, { newLeaf: createOnly, signal });
    const collision = createOnly ? "error" : "replace";

    return withPublicationLock<UploadWrite>(async () => {
      const target = await locateWritableTarget(root, path);

      await checkTarget(target, { targetPath: path, collision, expectedTargetVersion });
      signal.throwIfAborted();

      const temporary: StagedFile = await createStagedFile(
        target.parent,
        createOnly ? undefined : target.absolute,
      );

      return {
        workspaceId,
        path,
        target,
        size,
        collision,
        expectedTargetVersion,
        temporary,
      };
    }, signal);
  }

  async save(item: UploadWrite, signal: AbortSignal): Promise<UploadedFile> {
    if (item.temporary.bytesWritten !== item.size) {
      throw new AppError("invalid_argument", "Received body length is incomplete");
    }

    return withPublicationLock(async () => {
      const root = this.metadata.workspace(item.workspaceId).path;
      let path = item.path;
      let current = await locateWritableTarget(root, path, item.target);

      if (item.collision === "rename") {
        for (let number = 2; ; number++) {
          try {
            await entryInfo(current.absolute);
          } catch (error) {
            const code = error instanceof Error && "code" in error ? error.code : undefined;

            if (code === "ENOENT") {
              break;
            }

            throw error;
          }

          const name = attachmentName(item.target.name, number);

          path = posix.join(posix.dirname(item.path), name);
          current = { ...current, name, absolute: join(current.parent, name) };
        }
      }

      const target = await checkTarget(current, {
        targetPath: path,
        collision: item.collision === "replace" ? "replace" : "error",
        expectedTargetVersion: item.expectedTargetVersion,
      });

      await item.temporary.seal(
        target?.isFile() ? Number(target.mode & 0o777n) : 0o666 & ~process.umask(),
      );

      signal.throwIfAborted();
      await item.temporary.publish(current.absolute, { replace: item.collision === "replace" });

      return { path, size: item.size };
    }, signal);
  }
}

function attachmentName(original: string, number = 1): string {
  const cleaned = original
    .replace(/[^\p{L}\p{M}\p{N}.-]+/gu, "-")
    .replace(/-+/g, "-")
    .replace(/\.+$/, "");

  const suffix = number === 1 ? "" : `-${number}`;
  const extension = posix.extname(cleaned);
  const originalStem = cleaned.slice(0, cleaned.length - extension.length) || "file";
  const trimmedStem = originalStem.replace(/^-+|-+$/g, "") || "file";

  try {
    return entryName(fitAttachmentName(trimmedStem, suffix, extension));
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== "invalid_argument") {
      throw error;
    }

    if (trimmedStem === originalStem) {
      throw error;
    }

    return entryName(fitAttachmentName(originalStem, suffix, extension));
  }
}

function fitAttachmentName(originalStem: string, suffix: string, extension: string): string {
  const availableBytes = attachmentNameBytes - Buffer.byteLength(suffix);
  const stem = truncateName(originalStem, availableBytes - Buffer.byteLength(extension));

  if (stem) {
    return stem + suffix + extension;
  }

  return (truncateName(originalStem + extension, availableBytes) + suffix).replace(/\.+$/, "");
}

function truncateName(value: string, bytes: number): string {
  let result = "";

  for (const character of value) {
    bytes -= Buffer.byteLength(character);
    if (bytes < 0) {
      break;
    }

    result += character;
  }

  return result;
}

async function attachmentDirectory(parent: string, name: string): Promise<string> {
  const absolute = join(parent, name);

  try {
    await publishDirectory(absolute, { mode: 0o700 });
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;

    if (code !== "EEXIST") {
      throw error;
    }
  }

  if (!(await entryInfo(absolute)).isDirectory()) {
    throw new AppError("conflict", "Attachment path is not a regular directory");
  }

  return absolute;
}

async function ensureAttachmentIgnoreFile(directory: string): Promise<void> {
  const ignore = await locate(directory, ".gitignore");

  try {
    if ((await entryInfo(ignore.absolute)).isFile()) {
      return;
    }

    throw new AppError("conflict", "Attachment ignore file is not a regular file");
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;

    if (code !== "ENOENT") {
      throw error;
    }
  }

  await publishNewFile(ignore.absolute, { content: "*\n", mode: 0o600 });
}
