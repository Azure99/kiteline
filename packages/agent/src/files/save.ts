import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { gitRead } from "../git/process.js";
import { commandLine } from "../git/format.js";
import { dirname, join, resolve } from "node:path";
import { AppError, limits, type SavedFile } from "@kiteline/shared/protocol";
import { decodeText } from "@kiteline/shared/protocol/text";
import {
  checkIfFileChangedDuringRead,
  readExact,
  readTextTargetId,
  revisionOf,
  revisionDigest,
} from "./read.js";
import type { AgentConfig } from "../config.js";
import type { MetadataStore } from "../metadata.js";
import { rejectReservedTarget, withPublicationLock } from "./publish.js";
import {
  entryInfo,
  locate,
  logicalPath,
  readEntry,
  realPath,
  relativePath,
  versionOf,
} from "./paths.js";
import { createStagedFile, type StagedFile } from "./temporary.js";

export interface TextWrite {
  path: string;
  workspaceId: string;
  size: number;
  expectedRevision?: string;
  createOnly: boolean;
  textTargetId: string;
  temporary: StagedFile;
}

export class TextFiles {
  constructor(
    private config: AgentConfig,
    private metadata: MetadataStore,
  ) {}

  private absolute(workspaceId: string, path: string) {
    return join(this.metadata.workspace(workspaceId).path, relativePath(path));
  }

  async prepare(
    workspaceId: string,
    path: string,
    size: number,
    createOnly: boolean,
    expectedRevision: string | undefined,
    signal: AbortSignal,
  ): Promise<TextWrite> {
    if (size > this.config.limits.editorBytes) {
      throw new AppError("limit_exceeded", "Content to save exceeds the editing size limit");
    }

    if (createOnly ? expectedRevision !== undefined : !expectedRevision) {
      throw new AppError("invalid_argument", "Saving requires the corresponding file revision");
    }

    try {
      path = await logicalPath(this.metadata.workspace(workspaceId).path, path, {
        newLeaf: createOnly,
        signal,
      });
    } catch (error) {
      if (!createOnly && (error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new AppError("conflict", "Original file no longer exists; save as a new file");
      }

      throw error;
    }

    return withPublicationLock(async () => {
      let target: string;
      let textTargetId: string;

      if (createOnly) {
        const location = await locate(this.metadata.workspace(workspaceId).path, path);

        target = location.absolute;
        textTargetId = await readTextTargetId(target, location.parentInfo);

        try {
          await entryInfo(target);
          throw new AppError("conflict", "Target already exists", { path });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
          }
        }
      } else {
        try {
          target = await realPath(this.absolute(workspaceId, path));
          textTargetId = await readTextTargetId(target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            throw new AppError("conflict", "Original file no longer exists; save as a new file");
          }

          throw error;
        }
      }

      signal.throwIfAborted();
      rejectReservedTarget(target);
      const temporary = await createStagedFile(dirname(target), target);

      return {
        workspaceId,
        path,
        size,
        expectedRevision,
        createOnly,
        textTargetId,
        temporary,
      };
    }, signal);
  }

  async save(item: TextWrite, signal: AbortSignal): Promise<SavedFile> {
    if (item.temporary.bytesWritten !== item.size) {
      throw new AppError("invalid_argument", "Received body length is incomplete");
    }

    const content = await readExact(item.temporary.handle, item.size, signal);

    decodeText(content);

    // Discover the lock path before checking the destination. Running Git after
    // verification gave external edits an entire subprocess in which to go unnoticed.
    const lock = await findIndexLock(item.temporary.directory, signal);

    return withPublicationLock(async () => {
      signal.throwIfAborted();
      let target: string;
      let textTargetId: string;
      let original: BigIntStats | undefined;

      if (item.createOnly) {
        const location = await locate(this.metadata.workspace(item.workspaceId).path, item.path);

        target = location.absolute;
        textTargetId = await readTextTargetId(target, location.parentInfo);
      } else {
        let current;

        try {
          current = await this.currentVersion(item.workspaceId, item.path, signal);
        } catch (error) {
          if (
            (error as NodeJS.ErrnoException).code === "ENOENT" ||
            (error instanceof AppError && error.code === "not_found")
          ) {
            throw new AppError("conflict", "Original file no longer exists; save as a new file");
          }

          throw error;
        }

        target = current.resolvedPath;
        textTargetId = current.textTargetId;
        if (current.revision !== item.expectedRevision) {
          const location = await locate(this.metadata.workspace(item.workspaceId).path, item.path);
          const info = await entryInfo(location.absolute);

          throw new AppError("conflict", "File contents or location changed", {
            path: item.path,
            current: {
              entry: await readEntry(location.parent, Buffer.from(location.name), item.path),
              targetVersion: versionOf(location, info),
              revision: current.revision,
            },
          });
        }

        original = current.info;
      }

      if (textTargetId !== item.textTargetId) {
        throw new AppError("conflict", "Save location changed after preparation");
      }

      const mode = original ? Number(original.mode & 0o777n) : 0o666 & ~process.umask();
      const { dev } = await item.temporary.seal(mode);

      if (original && (await checkIfFileChangedDuringRead(target, original, textTargetId))) {
        throw new AppError("conflict", "File changed during verification");
      }

      if (lock) {
        await rejectIndexLock(lock);
      }

      signal.throwIfAborted();
      await item.temporary.publish(target, { replace: !item.createOnly });

      const result = {
        path: item.path,
        size: item.size,
        revision: revisionOf(textTargetId, dev, content),
      };

      return result;
    }, signal);
  }

  private async currentVersion(workspaceId: string, path: string, signal: AbortSignal) {
    const resolvedPath = await realPath(this.absolute(workspaceId, path));
    const file = await open(resolvedPath, constants.O_RDONLY | constants.O_NONBLOCK);

    try {
      const info = await file.stat({ bigint: true });

      if (!info.isFile()) {
        throw new AppError("conflict", "Original file type has changed");
      }

      const textTargetId = await readTextTargetId(resolvedPath);
      const hash = createHash("sha256");
      const block = Buffer.alloc(limits.dataChunkBytes);
      const size = Number(info.size);
      let offset = 0;

      while (offset < size) {
        signal.throwIfAborted();

        const { bytesRead } = await file.read(
          block,
          0,
          Math.min(block.length, size - offset),
          offset,
        );

        if (!bytesRead) {
          throw new AppError("conflict", "File changed during verification");
        }

        hash.update(block.subarray(0, bytesRead));
        offset += bytesRead;
      }

      return {
        resolvedPath,
        textTargetId,
        info,
        revision: revisionDigest(textTargetId, info.dev, hash.digest()),
      };
    } finally {
      await file.close();
    }
  }
}

async function findIndexLock(parent: string, signal: AbortSignal): Promise<string | undefined> {
  // This path can belong to an undiscovered or linked worktree, even through a symlink.
  try {
    const index = await gitRead(parent, ["rev-parse", "--git-path", "index.lock"], signal);
    const path = commandLine(index.bytes);

    return path ? resolve(parent, path) : undefined;
  } catch {
    // Saving must also work without Git or with a configuration Git cannot read.
    signal.throwIfAborted();
  }
}

async function rejectIndexLock(lock: string): Promise<void> {
  try {
    await lstat(lock);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return;
    }

    throw error;
  }

  throw new AppError("index_locked", `Git index lock exists: ${lock}`);
}
