import { agentLimits } from "../limits.js";
import { isUtf8 } from "node:buffer";
import { constants, type BigIntStats } from "node:fs";
import { chmod, mkdir, open, opendir, readlink, rmdir, unlink } from "node:fs/promises";
import { posix } from "node:path";
import {
  AppError,
  OperationError,
  asError,
  limits,
  record,
  type CopyItem,
  type KitelineError,
  type FileItemResult,
  type FileProgress,
  type PathError,
} from "@kiteline/shared/protocol";
import type { MetadataStore } from "../metadata.js";
import { withPublicationLock } from "./publish.js";
import {
  containsDirectory,
  entryInfo,
  linkType,
  locate,
  logicalPath,
  protectRoot,
  relativePath,
  sameObject,
} from "./paths.js";
import { checkTarget, targetAgain } from "./destination.js";
import { renameEntry } from "./rename.js";
import { TemporaryFiles, type StagedEntry } from "./temporary.js";

interface ObjectRef {
  path: string;
  location: Awaited<ReturnType<typeof locate>>;
  info: BigIntStats;
}

interface ResultState {
  completed: number;
  failed: number;
  failures: PathError[];
  detailBytes: number;
  budget: number;
  truncated: boolean;
  unknown: boolean;
  finished: boolean;
  changing: boolean;
  error?: KitelineError;
}

interface OperationContext {
  root: string;
  signal: AbortSignal;
  result: ResultState;
  countCompleted: (path: string) => void;
  reportBytes: (count: number) => void;
}

export class FileOperations {
  private executions = new Map<Promise<void>, AbortController>();
  private closing = false;
  constructor(
    private metadata: MetadataStore,
    private temporary: TemporaryFiles,
    private readonly notifyWritten: (workspaceId: string) => void,
  ) {}

  async close() {
    this.closing = true;
    for (const controller of this.executions.values()) {
      controller.abort(new AppError("cancelled", "Agent is stopping"));
    }

    await Promise.allSettled([...this.executions.keys()]);
  }

  async run(
    kind: "copy" | "move" | "delete",
    workspaceId: string,
    inputs: unknown,
    signal: AbortSignal,
    progress?: (value: FileProgress) => void,
  ) {
    if (this.closing) {
      throw new AppError("cancelled", "Agent is stopping");
    }

    if (this.executions.size >= limits.pendingRequestsPerDevice) {
      throw new AppError("busy", "File operations are still finishing; try again later");
    }

    const items = parseItems(kind, inputs);
    const root = this.metadata.workspace(workspaceId).path;
    const controller = new AbortController();

    signal = AbortSignal.any([signal, controller.signal]);
    // Reserve a conservative share for diagnostics alongside paths and other result fields.
    const detailBudgetDivisor = 4;

    const detailBudgetPerItem = Math.floor(
      agentLimits.resultBytes / (items.length * detailBudgetDivisor),
    );

    const states: ResultState[] = items.map(() => ({
      completed: 0,
      failed: 0,
      failures: [],
      detailBytes: 0,
      budget: detailBudgetPerItem,
      truncated: false,
      unknown: false,
      finished: false,
      changing: false,
    }));

    let resolve!: (result: { items: FileItemResult[] }) => void;
    let reject!: (error: unknown) => void;
    let settled = false;

    const response = new Promise<{ items: FileItemResult[] }>((yes, no) => {
      resolve = yes;
      reject = no;
    });

    let totalCompleted = 0;
    let bytes = 0;
    let lastProgress = 0;
    const progressIntervalMs = 200;

    const reportProgress = (path: string, { force = false }: { force?: boolean } = {}) => {
      if (!settled && (force || Date.now() - lastProgress >= progressIntervalMs)) {
        lastProgress = Date.now();
        progress?.({ phase: "running", currentPath: path, completedItems: totalCompleted, bytes });
      }
    };

    progress?.({ phase: "queued", completedItems: 0, bytes: 0 });

    const settle = (cancellation?: unknown) => {
      if (settled) {
        return;
      }

      settled = true;
      signal.removeEventListener("abort", cancel);

      const results = items.map((item, index) =>
        itemResult(item, states[index]!, kind, cancellation),
      );

      const result = { items: results };

      if (results.every((item) => item.outcome === "succeeded")) {
        return resolve(result);
      }

      let outcome: OperationError["outcome"];

      if (results.some((item) => item.outcome === "unknown")) {
        outcome = "unknown";
      } else if (results.some((item) => item.completedItems)) {
        outcome = "partial";
      } else {
        outcome = "failed";
      }

      const error = results.find((item) => item.error)?.error;

      reject(
        new OperationError(
          error?.code ?? "io_error",
          error?.message ?? "Some items were not completed",
          outcome,
          result,
        ),
      );
    };

    const cancel = () => settle(signal.reason);

    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) {
      cancel();
    }

    const execution = (async () => {
      for (const [index, item] of items.entries()) {
        const state = states[index]!;

        const markFinished = () => {
          state.finished = true;
        };

        const countCompleted = (path: string) => {
          state.completed++;
          totalCompleted++;
          reportProgress(path);
        };

        try {
          signal.throwIfAborted();

          const source = await withPublicationLock(async () => {
            const path = await logicalPath(root, item.path, false, signal);

            if (kind !== "delete") {
              item.targetPath = await logicalPath(
                root,
                item.targetPath,
                item.collision !== "replace",
                signal,
              );
            }

            const source = await capture(root, path);

            if (kind !== "copy") {
              await protectRoot(root, source.path, source.info);
            }

            return source;
          }, signal);

          const context: OperationContext = {
            root,
            signal,
            result: state,
            countCompleted,
            reportBytes: (count) => {
              bytes += count;
              reportProgress(source.path);
            },
          };

          if (kind === "delete") {
            await this.remove(context, source, markFinished);
          } else if (kind === "copy") {
            await this.copyEntry(context, { source, item, markFinished });
          } else {
            await this.moveEntry(context, { source, item, markFinished });
          }
        } catch (error) {
          fail(state, item.path, error);
        }

        state.finished = true;
        reportProgress(item.path, { force: true });
      }
    })();

    this.executions.set(execution, controller);

    void execution
      .then(() => settle(), reject)
      .finally(() => {
        signal.removeEventListener("abort", cancel);
        this.executions.delete(execution);
        this.notifyWritten(workspaceId);
      })
      .catch((error: unknown) => console.error("File operation completion:", error));

    return response;
  }

  private async remove(
    context: OperationContext,
    source: ObjectRef,
    markFinished: () => void = () => {},
  ) {
    const { root, signal, result, countCompleted } = context;

    signal.throwIfAborted();
    if (source.info.isDirectory()) {
      await this.children(root, source, signal, result, async (child) =>
        this.remove(context, child),
      );
    } else if (!source.info.isFile() && !source.info.isSymbolicLink()) {
      throw new AppError("unsupported", "Device nodes, sockets, and FIFOs cannot be deleted");
    }

    await withPublicationLock(async () => {
      const current = await verify(root, source);

      await change(
        result,
        signal,
        () =>
          current.info.isDirectory()
            ? rmdir(current.location.absolute)
            : unlink(current.location.absolute),
        () => {
          markFinished();
          countCompleted(source.path);
        },
      );
    }, signal);
  }

  private async copyEntry(
    context: OperationContext,
    {
      source,
      item,
      expectedParent,
      markFinished = () => {},
    }: {
      source: ObjectRef;
      item: CopyItem;
      expectedParent?: ObjectRef;
      markFinished?: () => void;
    },
  ) {
    const { root, signal, result } = context;
    const target = await prepareTarget(context, source, item, expectedParent);

    if (source.info.isDirectory()) {
      const created = await createTargetDirectory(context, source, item, target);

      await this.children(root, source, signal, result, async (child) => {
        const childTarget = posix.join(item.targetPath, child.location.name);

        await this.copyEntry(context, {
          source: child,
          item: { path: child.path, targetPath: childTarget, collision: "error" },
          expectedParent: created,
        });
      });

      await restoreDirectoryMode(context, source, created, markFinished);

      return;
    }

    const { temporary } = await this.copyFileOrLinkToTemporary(context, source, target.parent);

    try {
      await publishCopiedEntry(context, temporary, item, target, markFinished);
    } finally {
      await temporary.dispose();
    }
  }

  private async moveEntry(
    context: OperationContext,
    {
      source,
      item,
      expectedParent,
      markFinished = () => {},
    }: {
      source: ObjectRef;
      item: CopyItem;
      expectedParent?: ObjectRef;
      markFinished?: () => void;
    },
  ) {
    const { root, signal, result, countCompleted } = context;
    const target = await prepareTarget(context, source, item, expectedParent);

    try {
      await withPublicationLock(async () => {
        await verify(root, source);
        const current = await targetAgain(root, item.targetPath, target);
        const destination = await checkTarget(current, item, source.info.isDirectory());

        if (destination && sameObject(source.info, destination)) {
          throw new AppError(
            "invalid_argument",
            "Source and target refer to the same directory entry object",
          );
        }

        await change(
          result,
          signal,
          () =>
            renameEntry(source.location.absolute, current.absolute, {
              replace: item.collision === "replace",
            }),
          () => {
            markFinished();
            countCompleted(source.path);
          },
        );
      }, signal);

      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") {
        throw error;
      }
    }

    await this.moveAcrossFilesystems(context, source, item, target, markFinished);
  }

  private async moveAcrossFilesystems(
    context: OperationContext,
    source: ObjectRef,
    item: CopyItem,
    target: Awaited<ReturnType<typeof locate>>,
    markFinished: () => void,
  ) {
    const { root, signal, result } = context;

    if (source.info.isDirectory()) {
      const created = await createTargetDirectory(context, source, item, target);

      await this.children(root, source, signal, result, async (child) => {
        const childTarget = posix.join(item.targetPath, child.location.name);

        await this.moveEntry(context, {
          source: child,
          item: { path: child.path, targetPath: childTarget, collision: "error" },
          expectedParent: created,
        });
      });

      await restoreDirectoryMode(context, source, created);

      await withPublicationLock(async () => {
        await verify(root, source);
        await change(result, signal, () => rmdir(source.location.absolute), markFinished);
      }, signal);

      return;
    }

    const { temporary, copiedSource } = await this.copyFileOrLinkToTemporary(
      context,
      source,
      target.parent,
    );

    try {
      await publishCopiedEntry(context, temporary, item, target);

      await withPublicationLock(async () => {
        await verify(root, copiedSource, true);
        await change(result, signal, () => unlink(copiedSource.location.absolute), markFinished);
      }, signal);
    } finally {
      await temporary.dispose();
    }
  }

  private async copyFileOrLinkToTemporary(
    context: OperationContext,
    source: ObjectRef,
    parent: string,
  ) {
    const { signal, reportBytes } = context;
    let temporary: StagedEntry | undefined;

    try {
      if (source.info.isSymbolicLink()) {
        const text = await readlink(source.location.absolute, { encoding: "buffer" });

        temporary = await this.temporary.createLink(
          parent,
          text,
          signal,
          await linkType(source.location.absolute),
        );

        return { temporary, copiedSource: source };
      }

      const file = await open(source.location.absolute, constants.O_RDONLY | constants.O_NONBLOCK);

      try {
        const info = await file.stat({ bigint: true });

        if (!info.isFile() || !sameObject(info, source.info)) {
          throw new AppError("conflict", "Source file has changed");
        }

        const copiedSource = { ...source, info };
        const output = await this.temporary.create(parent, signal);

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
            throw new AppError("conflict", "Source file shrank during copying");
          }

          await output.write(block.subarray(0, bytesRead), signal);
          reportBytes(bytesRead);
        }

        const after = await file.stat({ bigint: true });

        if (!sameContentStat(info, after)) {
          throw new AppError("conflict", "Source file changed during copying");
        }

        await output.seal(Number(info.mode & 0o777n));

        return { temporary, copiedSource };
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

  private async children(
    root: string,
    source: ObjectRef,
    signal: AbortSignal,
    result: ResultState,
    visit: (child: ObjectRef) => Promise<void>,
  ) {
    const directory = await opendir(source.location.absolute, {
      encoding: "buffer" as BufferEncoding,
    });

    try {
      for (;;) {
        signal.throwIfAborted();
        const entry = await directory.read();

        if (!entry) {
          break;
        }

        const raw = Buffer.isBuffer(entry.name) ? entry.name : Buffer.from(entry.name);
        const path = posix.join(source.path, raw.toString("utf8"));

        try {
          if (!isUtf8(raw)) {
            throw new AppError("unsupported", "Name is not valid UTF-8; the item is retained");
          }

          const child = await withPublicationLock(async () => {
            await verify(root, source);

            return capture(root, path);
          }, signal);

          await visit(child);
        } catch (error) {
          fail(result, path, error);
        }
      }
    } finally {
      await directory.close();
    }
  }
}

function parseItems(kind: "copy" | "move" | "delete", inputs: unknown): CopyItem[] {
  if (!Array.isArray(inputs) || !inputs.length || inputs.length > agentLimits.listPageEntries) {
    throw new AppError("invalid_argument", "Select a limited number of files");
  }

  const items: CopyItem[] = inputs.map((input: unknown) => {
    if (kind === "delete") {
      return { path: relativePath(input), targetPath: "", collision: "error" };
    }

    const item = record(input);

    if (item.collision !== "error" && item.collision !== "replace") {
      throw new AppError("invalid_argument", "Invalid name conflict action");
    }

    if (
      item.collision === "replace"
        ? typeof item.expectedTargetVersion !== "string"
        : item.expectedTargetVersion !== undefined
    ) {
      throw new AppError("invalid_argument", "Replacement requires the confirmed target version");
    }

    return {
      path: relativePath(item.path),
      targetPath: relativePath(item.targetPath),
      collision: item.collision,
      expectedTargetVersion: item.expectedTargetVersion as string | undefined,
    };
  });

  if (Buffer.byteLength(JSON.stringify(items)) > agentLimits.resultBytes / 2) {
    throw new AppError(
      "limit_exceeded",
      "Selected paths exceed the operation limit; process them in batches",
    );
  }

  return items;
}

function itemOutcome(state: ResultState): FileItemResult["outcome"] {
  if (state.unknown) {
    return "unknown";
  }

  if (state.failed) {
    return state.completed ? "partial" : "failed";
  }

  return "succeeded";
}

function itemResult(
  item: CopyItem,
  source: ResultState,
  kind: "copy" | "move" | "delete",
  cancellation?: unknown,
): FileItemResult {
  const state = { ...source, failures: [...source.failures] };

  if (!state.finished && cancellation) {
    if (state.changing) {
      state.unknown = true;
    }

    fail(state, item.path, cancellation);
  }

  return {
    path: item.path,
    ...(kind !== "delete" ? { targetPath: item.targetPath } : {}),
    outcome: itemOutcome(state),
    completedItems: state.completed,
    ...(state.error ? { error: state.error } : {}),
    ...(state.failed ? { failures: state.failures, truncated: state.truncated } : {}),
  };
}

async function change<T>(
  state: ResultState,
  signal: AbortSignal,
  action: () => Promise<T>,
  confirmed: () => void,
) {
  signal.throwIfAborted();
  state.changing = true;
  let value: T;

  try {
    value = await action();
  } catch (error) {
    if (error instanceof OperationError && error.outcome === "unknown") {
      state.unknown = true;
    }

    throw error;
  } finally {
    state.changing = false;
  }

  confirmed();

  return value;
}

async function createTargetDirectory(
  context: OperationContext,
  source: ObjectRef,
  item: CopyItem,
  target: Awaited<ReturnType<typeof locate>>,
) {
  const { root, signal, result, countCompleted } = context;

  return withPublicationLock(async () => {
    const current = await targetAgain(root, item.targetPath, target);

    await change(
      result,
      signal,
      () => mkdir(current.absolute, { mode: Number(source.info.mode & 0o777n) | 0o700 }),
      () => countCompleted(item.targetPath),
    );

    return capture(root, item.targetPath);
  }, signal);
}

async function restoreDirectoryMode(
  context: OperationContext,
  source: ObjectRef,
  created: ObjectRef,
  confirmed: () => void = () => {},
) {
  const { root, signal, result } = context;

  await withPublicationLock(async () => {
    await verify(root, created);

    await change(
      result,
      signal,
      () => chmod(created.location.absolute, Number(source.info.mode & 0o777n)),
      confirmed,
    );
  }, signal);
}

async function publishCopiedEntry(
  context: OperationContext,
  temporary: StagedEntry,
  item: CopyItem,
  target: Awaited<ReturnType<typeof locate>>,
  confirmed: () => void = () => {},
) {
  const { root, signal, result, countCompleted } = context;

  await withPublicationLock(async () => {
    const current = await targetAgain(root, item.targetPath, target);

    await checkTarget(current, item, false);

    await change(
      result,
      signal,
      () => temporary.publish(current.absolute, { replace: item.collision === "replace" }),
      () => {
        confirmed();
        countCompleted(item.targetPath);
      },
    );
  }, signal);
}

async function prepareTarget(
  context: OperationContext,
  source: ObjectRef,
  item: CopyItem,
  expectedParent?: ObjectRef,
) {
  const { root, signal } = context;

  if (!source.info.isDirectory() && !source.info.isFile() && !source.info.isSymbolicLink()) {
    throw new AppError("unsupported", "Device nodes, sockets, and FIFOs cannot be copied");
  }

  return withPublicationLock(async () => {
    await verify(root, source);
    const target = await locate(root, item.targetPath);

    if (expectedParent && !sameObject(target.parentInfo, expectedParent.info)) {
      throw new AppError("conflict", "Target directory has changed");
    }

    if (source.location.absolute === target.absolute) {
      throw new AppError("invalid_argument", "Source and target are the same");
    }

    if (source.info.isDirectory() && (await containsDirectory(source.info, target.parent))) {
      throw new AppError(
        "invalid_argument",
        "Cannot copy or move an item into itself or a subdirectory",
      );
    }

    await checkTarget(target, item, source.info.isDirectory());

    return target;
  }, signal);
}

async function capture(root: string, path: string): Promise<ObjectRef> {
  const location = await locate(root, path);

  return { path, location, info: await entryInfo(location.absolute) };
}

async function verify(root: string, original: ObjectRef, content = false) {
  const current = await capture(root, original.path);

  if (
    current.location.parent !== original.location.parent ||
    !sameObject(current.location.parentInfo, original.location.parentInfo) ||
    !sameObject(current.info, original.info) ||
    (content && !sameContentStat(current.info, original.info))
  ) {
    throw new AppError(
      "conflict",
      "Source path or file has changed; the current object is retained",
    );
  }

  return current;
}

function sameContentStat(a: BigIntStats, b: BigIntStats) {
  // Recheck content metadata before deleting the source of a cross-device move.
  return a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function fail(state: ResultState, path: string, error: unknown) {
  state.failed++;
  if (error instanceof OperationError && error.outcome === "unknown") {
    state.unknown = true;
  }

  const failure = { path, error: asError(error) };

  if (!state.error) {
    // Leave conservative room for error fields and message encoding.
    const errorFieldsReserveBytes = 100;
    const messageEncodingDivisor = 3;
    const minimumMessageLength = 16;

    const maxErrorMessageLength = Math.max(
      minimumMessageLength,
      Math.floor((state.budget - errorFieldsReserveBytes) / messageEncodingDivisor),
    );

    state.error = {
      code: failure.error.code,
      message: failure.error.message.slice(0, maxErrorMessageLength),
    };

    state.detailBytes += Buffer.byteLength(JSON.stringify(state.error));
    if (state.error.message.length !== failure.error.message.length) {
      state.truncated = true;
    }
  }

  const size = Buffer.byteLength(JSON.stringify(failure));

  if (
    state.detailBytes + size <= state.budget &&
    state.failures.length < agentLimits.listPageEntries
  ) {
    state.failures.push(failure);
    state.detailBytes += size;
  } else {
    state.truncated = true;
  }
}
