import { isUtf8 } from "node:buffer";
import { constants, type BigIntStats } from "node:fs";
import { chmod, open, opendir, readlink, rmdir, unlink, type FileHandle } from "node:fs/promises";
import { posix } from "node:path";
import {
  AppError,
  OperationError,
  asError,
  limits,
  optionalString,
  record,
  type CopyItem,
  type CopyTarget,
  type FileItemResult,
  type FileProgress,
  type FileSource,
  type KitelineError,
  type RpcResult,
} from "@kiteline/shared/protocol";
import { agentLimits } from "../limits.js";
import type { MetadataStore } from "../metadata.js";
import { publishDirectory, rejectReservedTarget, withPublicationLock } from "./publish.js";
import {
  checkSourceVersion,
  containsDirectory,
  entryInfo,
  fileSource,
  linkType,
  locate,
  logicalPath,
  protectRoot,
  relativePath,
  sameObject,
  versionOf,
} from "./paths.js";
import { checkTarget, targetAgain } from "./destination.js";
import { renameEntry } from "./rename.js";
import {
  createStagedFile,
  rejectOpenWrite,
  withStagedLink,
  type StagedEntry,
  type StagedFile,
} from "./temporary.js";

type EntryOperation =
  | { kind: "delete"; source: FileSource }
  | ({ kind: "copy" | "move" } & CopyItem);

interface BatchItem {
  operation: EntryOperation;
  phase: "pending" | "changing" | FileItemResult["outcome"];
  error?: KitelineError;
}

export class FileOperations {
  private executions = new Map<Promise<void>, AbortController>();
  private closing = false;

  constructor(
    private metadata: MetadataStore,
    private readonly notifyWritten: (workspaceId: string) => void,
  ) {}

  async close(): Promise<void> {
    this.closing = true;
    for (const controller of this.executions.values()) {
      controller.abort(new AppError("cancelled", "Agent is stopping"));
    }

    await Promise.allSettled([...this.executions.keys()]);
  }

  async run(
    kind: EntryOperation["kind"],
    workspaceId: string,
    inputs: unknown,
    admission: AbortSignal,
    {
      progress,
      runningSignal = admission,
    }: {
      progress?: (value: FileProgress) => void;
      runningSignal?: AbortSignal;
    } = {},
  ): Promise<{ items: FileItemResult[] }> {
    if (this.closing) {
      throw new AppError("cancelled", "Agent is stopping");
    }

    if (this.executions.size >= limits.pendingRequestsPerDevice) {
      throw new AppError("busy", "File operations are still finishing. Try again later.");
    }

    const items = parseItems(kind, inputs);
    const root = this.metadata.workspace(workspaceId).path;
    const controller = new AbortController();

    const signal = AbortSignal.any([runningSignal, controller.signal]);

    // Cancellation snapshots the results immediately. The execution owns its slot through cleanup.
    let cancel!: () => void;

    const cancelled = new Promise<FileItemResult[]>((resolve) => {
      cancel = () => resolve(itemResults(items, signal.reason));
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) {
        cancel();
      }
    });

    const execution = executeBatch(root, items, { admission, signal }, progress);

    this.executions.set(execution, controller);

    void execution
      .finally(() => {
        this.executions.delete(execution);
        this.notifyWritten(workspaceId);
      })
      .catch((error: unknown) => console.error("File operation completion:", error));

    try {
      const interrupted = await Promise.race([execution, cancelled]);

      return batchResult(interrupted ?? itemResults(items, admission.reason ?? signal.reason));
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }
}

function parseItems(kind: EntryOperation["kind"], inputs: unknown): BatchItem[] {
  if (!Array.isArray(inputs) || !inputs.length || inputs.length > agentLimits.listPageEntries) {
    throw new AppError("invalid_argument", "Select a limited number of files");
  }

  const operations = inputs.map((input: unknown): EntryOperation => {
    if (kind === "delete") {
      return { kind, source: fileSource(input) };
    }

    const item = record(input);

    if (item.collision !== "error" && item.collision !== "replace") {
      throw new AppError("invalid_argument", "Invalid name conflict action");
    }

    const { collision } = item;
    const expectedTargetVersion = optionalString(item.expectedTargetVersion);

    if (collision === "replace" && typeof expectedTargetVersion !== "string") {
      throw new AppError("invalid_argument", "Replacement requires the confirmed target version");
    }

    if (collision === "error" && expectedTargetVersion !== undefined) {
      throw new AppError("invalid_argument", "Only replacements accept a target version");
    }

    return {
      kind,
      source: fileSource(item.source),
      targetPath: relativePath(item.targetPath),
      collision,
      expectedTargetVersion,
    };
  });

  const paths = operations.map(resultPaths);

  if (Buffer.byteLength(JSON.stringify(paths)) > agentLimits.resultBytes / 2) {
    throw new AppError(
      "limit_exceeded",
      "Selected paths exceed the operation limit. Process them in batches.",
    );
  }

  return operations.map((operation) => ({ operation, phase: "pending" }));
}

function resultPaths(operation: EntryOperation): Pick<FileItemResult, "path" | "targetPath"> {
  const path = operation.source.path;

  return operation.kind === "delete" ? { path } : { path, targetPath: operation.targetPath };
}

function itemResults(items: BatchItem[], cancellation: unknown): FileItemResult[] {
  // Reserve half the result for paths and a quarter for codes and other fields.
  const messageBudget = agentLimits.resultBytes / 4;
  const maxEscapedBytesPerCodeUnit = 6;
  const messageLimit = Math.floor(messageBudget / items.length / maxEscapedBytesPerCodeUnit);

  return items.map(({ operation, phase, error }) => {
    const paths = resultPaths(operation);

    if (phase === "succeeded") {
      return { ...paths, outcome: "succeeded" };
    }

    const { code, message } = error ?? asError(cancellation);
    let outcome: FileItemResult["outcome"] = "failed";

    if (phase === "changing" || phase === "unknown") {
      outcome = "unknown";
    } else if (phase === "partial") {
      outcome = "partial";
    }

    const summary =
      message.length > messageLimit ? `${message.slice(0, messageLimit - 1)}…` : message;

    return {
      ...paths,
      outcome,
      error: { code, message: summary },
    };
  });
}

function batchResult(items: FileItemResult[]): RpcResult<"files.copy"> {
  const error = items.find((item) => item.error)?.error;

  if (!error) {
    return { items };
  }

  let outcome: OperationError["outcome"] = "failed";

  if (items.some((item) => item.outcome === "unknown")) {
    outcome = "unknown";
  } else if (items.some((item) => item.outcome !== "failed")) {
    outcome = "partial";
  }

  throw OperationError.from(error, outcome, { items });
}

async function executeBatch(
  root: string,
  items: BatchItem[],
  { admission, signal }: { admission: AbortSignal; signal: AbortSignal },
  progress?: (value: FileProgress) => void,
): Promise<void> {
  progress?.({ phase: "queued", completedItems: 0 });

  for (const [completedItems, item] of items.entries()) {
    if (admission.aborted || signal.aborted) {
      return;
    }

    progress?.({ phase: "running", currentPath: item.operation.source.path, completedItems });

    const publish: OperationContext["publish"] = async (effect, change) => {
      signal.throwIfAborted();
      const previous = item.phase;

      item.phase = "changing";

      try {
        await change();
        item.phase = effect;
      } catch (error) {
        item.phase =
          error instanceof OperationError && error.outcome === "unknown" ? "unknown" : previous;

        throw error;
      }
    };

    try {
      await applyOperation(item.operation, { root, signal, publish }, admission);
      item.phase = "succeeded";
    } catch (error) {
      if (item.phase === "pending") {
        item.phase = "failed";
      }

      item.error = asError(error);
    }
  }

  if (!signal.aborted && !admission.aborted) {
    progress?.({ phase: "running", completedItems: items.length });
  }
}

type PublicationEffect = "succeeded" | "partial";

interface OperationContext {
  root: string;
  signal: AbortSignal;
  publish: (effect: PublicationEffect, change: () => Promise<void>) => Promise<void>;
}

interface Source {
  path: string;
  version: string;
  location: Awaited<ReturnType<typeof locate>>;
  info: BigIntStats;
}

async function readSource(root: string, path: string, version?: string): Promise<Source> {
  const location = await locate(root, path);
  const info = await entryInfo(location.absolute);

  if (version !== undefined) {
    checkSourceVersion(location, info, version);
  }

  rejectOpenWrite(info);
  if (!info.isDirectory() && !info.isFile() && !info.isSymbolicLink()) {
    throw new AppError("unsupported", `Unsupported file type: ${path}`);
  }

  return { path, version: version ?? versionOf(location, info), location, info };
}

interface Transfer extends CopyTarget {
  source: Source;
  target: Awaited<ReturnType<typeof locate>>;
}

async function applyOperation(
  operation: EntryOperation,
  context: OperationContext,
  admission: AbortSignal,
): Promise<void> {
  const { root, signal, publish } = context;

  const prepared = await withPublicationLock(async () => {
    const path = await logicalPath(root, operation.source.path, { signal });
    const selected = await readSource(root, path, operation.source.version);

    if (operation.kind === "move") {
      await protectRoot(root, path, selected.info);
    }

    if (operation.kind === "delete") {
      return { kind: operation.kind, source: selected };
    }

    operation.targetPath = await logicalPath(root, operation.targetPath, {
      newLeaf: operation.collision !== "replace",
      signal,
    });

    const transfer = await prepareTransfer(root, selected, operation);

    if (operation.kind === "copy") {
      return { kind: operation.kind, ...transfer };
    }

    const target = await targetAgain(root, transfer.targetPath, transfer.target);

    await readSource(root, selected.path, selected.version);
    await checkTarget(target, transfer, selected.info);

    await publish("succeeded", async () => {
      try {
        await renameEntry(selected.location.absolute, target.absolute, {
          replace: transfer.collision === "replace",
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EXDEV") {
          throw new AppError("cross_device", "Cannot move this item by direct rename (EXDEV)");
        }

        throw error;
      }
    });
  }, admission);

  if (prepared?.kind === "delete") {
    return removeEntry(context, prepared.source, "succeeded");
  }

  if (prepared?.kind === "copy") {
    return copyEntry(context, prepared, "succeeded");
  }
}

async function prepareTransfer(
  root: string,
  source: Source,
  item: CopyTarget,
  parent?: BigIntStats,
): Promise<Transfer> {
  const target = await locate(root, item.targetPath);

  if (parent) {
    checkCreatedDirectory(parent, target.parentInfo);
  }

  if (source.location.absolute === target.absolute) {
    throw new AppError("invalid_argument", "Source and target are the same");
  }

  if (source.info.isDirectory() && (await containsDirectory(source.info, target.parent))) {
    throw new AppError("invalid_argument", "Cannot copy or move a directory into itself");
  }

  const destination = await checkTarget(target, item, source.info);

  if (destination && sameObject(source.info, destination)) {
    throw new AppError("invalid_argument", "Source and target refer to the same object");
  }

  return { ...item, source, target };
}

type DirectoryState = "unchanged" | "removed-children";

async function verifySourceDirectory(
  root: string,
  source: Source,
  state: DirectoryState,
): Promise<void> {
  const location = await locate(root, source.path);
  const info = await entryInfo(location.absolute);

  if (state === "unchanged") {
    checkSourceVersion(location, info, source.version);

    return;
  }

  // Removing our own children changes directory timestamps.
  if (
    !info.isDirectory() ||
    !sameObject(source.info, info) ||
    location.parent !== source.location.parent ||
    !sameObject(location.parentInfo, source.location.parentInfo)
  ) {
    throw new AppError("source_changed", `Directory changed: ${source.path}`);
  }
}

async function visitChildren(
  context: OperationContext,
  source: Source,
  kind: "copy" | "delete",
  visit: (child: Source) => Promise<void>,
): Promise<DirectoryState> {
  const { root, signal } = context;

  signal.throwIfAborted();

  const directory = await opendir(source.location.absolute, {
    encoding: "buffer" as BufferEncoding,
  });

  let state: DirectoryState = "unchanged";

  for await (const entry of directory) {
    signal.throwIfAborted();
    const rawName = Buffer.from(entry.name);

    if (!isUtf8(rawName)) {
      throw new AppError("unsupported", `Name is not valid UTF-8 in ${source.path}`);
    }

    const child = await withPublicationLock(async () => {
      await verifySourceDirectory(root, source, state);
      const path = posix.join(source.path, rawName.toString());
      const child = await readSource(root, path);

      if (!sameObject(child.location.parentInfo, source.info)) {
        throw new AppError("source_changed", `Directory changed: ${source.path}`);
      }

      return child;
    }, signal);

    await visit(child);
    if (kind === "delete") {
      state = "removed-children";
    }
  }

  return state;
}

async function tryRemoveDirectory(
  context: OperationContext,
  path: string,
  effect: PublicationEffect,
): Promise<"removed" | "nonempty"> {
  rejectReservedTarget(path);

  try {
    await context.publish(effect, () => rmdir(path));

    return "removed";
  } catch (error) {
    // EPERM as well as EBUSY can protect a mounted directory from removal.
    const { code } = error as NodeJS.ErrnoException;

    if (code === "ENOTEMPTY" || code === "EEXIST") {
      return "nonempty";
    }

    if (code === "EBUSY") {
      throw new AppError("busy", `Directory is busy: ${path}`);
    }

    throw error;
  }
}

async function removeEntry(
  context: OperationContext,
  source: Source,
  effect: PublicationEffect,
): Promise<void> {
  const { root, signal, publish } = context;
  const path = source.location.absolute;

  const result = await withPublicationLock(async () => {
    await protectRoot(root, source.path, source.info);
    await readSource(root, source.path, source.version);
    if (!source.info.isDirectory()) {
      rejectReservedTarget(path);

      return publish(effect, () => unlink(path));
    }

    // Windows volume mount points share the junction tag but lstat reports a directory.
    if (process.platform === "win32" && (await linkType(path)) === "junction") {
      throw new AppError("unsupported", `Cannot remove a volume mount point: ${source.path}`);
    }

    return tryRemoveDirectory(context, path, effect);
  }, signal);

  if (result !== "nonempty") {
    return;
  }

  const state = await visitChildren(context, source, "delete", (child) =>
    removeEntry(context, child, "partial"),
  );

  await withPublicationLock(async () => {
    await verifySourceDirectory(root, source, state);
    if ((await tryRemoveDirectory(context, path, effect)) === "nonempty") {
      throw new AppError("directory_not_empty", `Directory is still not empty: ${source.path}`);
    }
  }, signal);
}

function checkCreatedDirectory(expected: BigIntStats, current: BigIntStats): void {
  if (!current.isDirectory() || !sameObject(expected, current) || current.mode !== expected.mode) {
    throw new AppError("conflict", "Target directory has changed");
  }
}

async function copyEntry(
  context: OperationContext,
  item: Transfer,
  effect: PublicationEffect,
): Promise<void> {
  if (item.source.info.isDirectory()) {
    return copyDirectory(context, item);
  }

  return copyAndPublishEntry(context, item, effect);
}

const directoryOwnerAccess = 0o700;

async function copyDirectory(
  context: OperationContext,
  { source, targetPath, target }: Transfer,
): Promise<void> {
  const { root, signal, publish } = context;
  const mode = Number(source.info.mode & 0o777n);
  let handle: FileHandle | undefined;

  try {
    const created = await withPublicationLock(async () => {
      await readSource(root, source.path, source.version);
      const current = await targetAgain(root, targetPath, target);

      await publish("partial", () =>
        publishDirectory(current.absolute, { mode: mode | directoryOwnerAccess }),
      );

      if (process.platform === "win32") {
        return entryInfo(current.absolute);
      }

      // Keep the inode in use even if the directory is removed and its name reused.
      handle = await open(
        current.absolute,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );

      return handle.stat({ bigint: true });
    }, signal);

    try {
      await visitChildren(context, source, "copy", async (child) => {
        const destination: CopyTarget = {
          targetPath: posix.join(targetPath, child.location.name),
          collision: "error",
        };

        const transfer = await withPublicationLock(
          () => prepareTransfer(root, child, destination, created),
          signal,
        );

        await copyEntry(context, transfer, "partial");
      });

      await withPublicationLock(async () => {
        await verifySourceDirectory(root, source, "unchanged");
        const current = await targetAgain(root, targetPath, target);

        checkCreatedDirectory(created, await entryInfo(current.absolute));
        signal.throwIfAborted();
        if (handle) {
          await handle.chmod(mode);
        } else {
          await chmod(current.absolute, mode);
        }
      }, signal);
    } catch (error) {
      if (handle) {
        await revokeOwnerAccess(handle, created, mode).catch((reason: unknown) => {
          console.error("Directory permission cleanup:", targetPath, reason);
        });
      }

      throw error;
    }
  } finally {
    await handle?.close();
  }
}

async function revokeOwnerAccess(
  handle: FileHandle,
  created: BigIntStats,
  mode: number,
): Promise<void> {
  // Remove only temporary owner permissions, keeping inherited bits and the umask.
  const temporary = directoryOwnerAccess & ~mode;
  const original = Number(created.mode & 0o7777n);

  if (temporary & original) {
    await withPublicationLock(async () => {
      const current = await handle.stat({ bigint: true });

      if (current.mode === created.mode) {
        await handle.chmod(original & ~temporary);
      }
    });
  }
}

async function copyAndPublishEntry(
  context: OperationContext,
  item: Transfer,
  effect: PublicationEffect,
): Promise<void> {
  const { source, target } = item;
  const { root, signal, publish } = context;
  const copy = await prepareCopy(context, item);

  try {
    await withPublicationLock(async () => {
      const current = await targetAgain(root, item.targetPath, target);

      await readSource(root, source.path, source.version);
      await checkTarget(current, item, source.info);

      const publishCopy = (temporary: StagedEntry): Promise<void> =>
        publish(effect, () =>
          temporary.publish(current.absolute, { replace: item.collision === "replace" }),
        );

      if (copy.file) {
        await copy.file.seal(Number(source.info.mode & 0o777n));

        return publishCopy(copy.file);
      }

      signal.throwIfAborted();

      return withStagedLink(current.parent, copy.link, publishCopy);
    }, signal);
  } finally {
    await copy.file?.dispose();
  }
}

async function prepareCopy(
  context: OperationContext,
  item: Transfer,
): Promise<
  | { link: { target: Buffer; type: Awaited<ReturnType<typeof linkType>> }; file?: never }
  | { file: StagedFile; link?: never }
> {
  const { root, signal } = context;
  const { source } = item;

  if (source.info.isSymbolicLink()) {
    const target = await readlink(source.location.absolute, { encoding: "buffer" });
    const type = await linkType(source.location.absolute);

    return { link: { target, type } };
  }

  let temporary: StagedFile | undefined;

  try {
    const file = await open(source.location.absolute, constants.O_RDONLY | constants.O_NONBLOCK);

    try {
      const info = await file.stat({ bigint: true });

      checkSourceVersion(source.location, info, source.version);

      const output = await withPublicationLock(async () => {
        const current = await targetAgain(root, item.targetPath, item.target);

        signal.throwIfAborted();

        return createStagedFile(current.parent);
      }, signal);

      temporary = output;
      const block = Buffer.alloc(limits.dataChunkBytes);

      while (output.bytesWritten < Number(info.size)) {
        signal.throwIfAborted();

        const { bytesRead } = await file.read(
          block,
          0,
          Math.min(block.length, Number(info.size) - output.bytesWritten),
          output.bytesWritten,
        );

        if (!bytesRead) {
          throw new AppError("source_changed", "Source file shrank during copying");
        }

        await output.write(block.subarray(0, bytesRead), signal);
      }

      const after = await file.stat({ bigint: true });

      checkSourceVersion(source.location, after, source.version);

      return { file: temporary };
    } finally {
      await file.close();
    }
  } catch (error) {
    if (temporary) {
      await temporary.dispose();
    }

    throw error;
  }
}
