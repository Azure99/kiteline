import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, open, symlink, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AppError, OperationError } from "@kiteline/shared/protocol";
import { sameObject } from "./paths.js";
import { publicationPath, rejectReservedTarget, withPublicationLock } from "./publish.js";
import { renameEntry } from "./rename.js";

// Cancellation after close can leave the temporary file visible until cleanup takes the lock.
const openWrites = new Map<BigIntStats, string | undefined>();

export function rejectOpenWrite(info: BigIntStats): void {
  for (const identity of openWrites.keys()) {
    if (sameObject(identity, info)) {
      throw new AppError("busy", "A file is still being written");
    }
  }
}

export class StagedEntry {
  private publication: "unpublished" | "published" | "uncertain" = "unpublished";
  constructor(protected readonly path: string) {}

  get mayHaveChangedTarget(): boolean {
    return this.publication !== "unpublished";
  }

  protected removeUnpublished(): Promise<void> {
    return unlink(this.path);
  }

  async publish(target: string, options: { replace: boolean }): Promise<void> {
    try {
      await renameEntry(this.path, target, options);
      this.publication = "published";
    } catch (error) {
      if (error instanceof OperationError && error.outcome === "unknown") {
        this.publication = "uncertain";
      }

      throw error;
    }
  }

  async dispose({ lock }: { lock: "acquire" | "held" } = { lock: "acquire" }): Promise<void> {
    if (this.publication === "published") {
      return;
    }

    try {
      if (lock === "held") {
        await this.removeUnpublished();
      } else {
        await withPublicationLock(() => this.removeUnpublished());
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error("Temporary file cleanup:", this.path, error);
      }
    }
  }
}

export class StagedFile extends StagedEntry {
  private written = 0;
  private identity?: BigIntStats;
  constructor(
    path: string,
    readonly handle: FileHandle,
  ) {
    super(path);
  }

  get directory(): string {
    return dirname(this.path);
  }

  get bytesWritten(): number {
    return this.written;
  }

  async write(bytes: Buffer, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    let offset = 0;

    while (offset < bytes.length) {
      signal.throwIfAborted();

      const { bytesWritten } = await this.handle.write(
        bytes,
        offset,
        bytes.length - offset,
        this.written,
      );

      if (!bytesWritten) {
        throw new AppError("io_error", "File writing could not continue");
      }

      offset += bytesWritten;
      this.written += bytesWritten;
    }
  }

  async seal(mode: number): Promise<BigIntStats> {
    await this.handle.chmod(mode);

    return this.verifyAndClose();
  }

  async readIdentity(): Promise<BigIntStats> {
    this.identity ??= await this.handle.stat({ bigint: true });

    return this.identity;
  }

  private async verifyIdentity(): Promise<BigIntStats> {
    // Keep the handle open until the locked check so a replacement cannot reuse its inode.
    const identity = await this.readIdentity();
    const current = await lstat(this.path, { bigint: true });

    if (!sameObject(identity, current)) {
      throw new AppError("conflict", "Temporary path now refers to another file");
    }

    return identity;
  }

  async verifyAndClose(): Promise<BigIntStats> {
    const identity = await this.verifyIdentity();

    await this.handle.close();

    return identity;
  }

  private unregisterWrite(): void {
    if (this.identity) {
      openWrites.delete(this.identity);
    }
  }

  override async publish(target: string, options: { replace: boolean }): Promise<void> {
    await super.publish(target, options);
    this.unregisterWrite();
  }

  protected override async removeUnpublished(): Promise<void> {
    try {
      await this.verifyIdentity();
    } finally {
      this.unregisterWrite();

      await this.handle.close().catch((error: unknown) => {
        console.error("Temporary file close:", this.path, error);
      });
    }

    await super.removeUnpublished();
  }
}

function temporaryPath(parent: string): string {
  return join(parent, `.kiteline-${randomUUID()}.tmp`);
}

// The caller holds the publication lock during creation and again during publication.
export async function createStagedFile(parent: string, saveTarget?: string): Promise<StagedFile> {
  const target = saveTarget && publicationPath(saveTarget);

  if (target) {
    for (const pending of openWrites.values()) {
      if (pending === target) {
        throw new AppError("busy", "Another write to this file is in progress");
      }
    }
  }

  const path = temporaryPath(parent);
  const handle = await open(path, "wx+", 0o600);
  const file = new StagedFile(path, handle);

  try {
    const identity = await file.readIdentity();

    openWrites.set(identity, target);

    return file;
  } catch (error) {
    await file.dispose({ lock: "held" });
    throw error;
  }
}

// The caller holds the publication lock through creation, rename and cleanup.
export async function publishNewFile(
  target: string,
  { content, mode }: { content: string; mode?: number },
): Promise<void> {
  rejectReservedTarget(target);
  const path = temporaryPath(dirname(target));
  const handle = await open(path, "wx", mode);
  const temporary = new StagedFile(path, handle);

  try {
    if (content.length > 0) {
      await handle.writeFile(content);
    }

    await temporary.verifyAndClose();
    await temporary.publish(target, { replace: false });
  } finally {
    await temporary.dispose({ lock: "held" });
  }
}

// Keep the publication lock through the rename and any cleanup. A link has no open handle.
export async function withStagedLink(
  parent: string,
  link: { target: Buffer; type?: "file" | "dir" | "junction" },
  publish: (entry: StagedEntry) => Promise<void>,
): Promise<void> {
  const path = temporaryPath(parent);

  await symlink(link.target, path, link.type);
  const temporary = new StagedEntry(path);

  try {
    await publish(temporary);
  } finally {
    await temporary.dispose({ lock: "held" });
  }
}
