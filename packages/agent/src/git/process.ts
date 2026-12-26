import { agentLimits } from "../limits.js";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import { AppError, asError, OperationError } from "@kiteline/shared/protocol";
import { BytePrefix } from "@kiteline/shared/node/buffers";
import { stopGroup, waitForGroup } from "../process-group.js";
import { JobChild, spawnJob } from "@kiteline/shared/windows/job";
import { windowsExecutable } from "../tools.js";
import { GitRecords } from "./format.js";

interface WriteOptions {
  input?: Buffer | string;
  env?: NodeJS.ProcessEnv;
}

type ReadOptions = WriteOptions & {
  allowedCodes?: number[];
} & (
    | { maxBytes?: number; truncate?: boolean; onData?: never }
    | { onData: (data: Buffer) => void; maxBytes?: never; truncate?: never }
  );

type GitRequest =
  | { kind: "read"; options: ReadOptions }
  | { kind: "lines"; output: PassThrough }
  | { kind: "write"; options: WriteOptions };

interface GitResult {
  stdout: BytePrefix;
  stderr: BytePrefix;
  code: number | null;
  error: unknown;
  started: boolean;
}

interface GitReadResult {
  bytes: Buffer;
  text: string;
  stderr: string;
  truncated: boolean;
  code: number | null;
}

// Inherited values would redirect repository discovery or change pathspec matching, so Git
// could act on a different repository or paths than the one the agent resolved.
const repositoryEnvironment = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_SHALLOW_FILE",
  "GIT_GRAFT_FILE",
  "GIT_REPLACE_REF_BASE",
  "GIT_NAMESPACE",
  "GIT_REFERENCE_BACKEND",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_PREFIX",
  "GIT_INTERNAL_SUPER_PREFIX",
  "GIT_QUARANTINE_PATH",
  "GIT_LITERAL_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
]);

const processGroupStopGraceMs = 1000;
const outputDrainTimeoutMs = 1000;

function checkReadResult(
  { stdout, stderr, code, error }: GitResult,
  signal: AbortSignal,
  allowedCodes: number[] = [0],
): void {
  signal.throwIfAborted();
  if (error) {
    throw error;
  }

  if (!stdout.truncated && !allowedCodes.includes(code ?? -1)) {
    throw new AppError("io_error", stderr.text().trim() || "Git command failed", {
      exitCode: code,
    });
  }
}

export async function gitRead(
  root: string,
  args: string[],
  signal: AbortSignal,
  options: ReadOptions = {},
): Promise<GitReadResult> {
  const result: GitResult = await runGit(root, args, signal, { kind: "read", options });

  checkReadResult(result, signal, options.allowedCodes);
  const { stdout, stderr, code }: GitResult = result;

  return {
    bytes: stdout.bytes,
    text: stdout.text(),
    stderr: stderr.text(),
    truncated: stdout.truncated || stderr.truncated,
    code,
  };
}

export async function* readGitLineBatches(
  root: string,
  args: string[],
  signal: AbortSignal,
): AsyncGenerator<readonly Buffer[], void> {
  const output: PassThrough = new PassThrough();

  const command: Promise<void> = runGit(root, args, signal, { kind: "lines", output })
    .then((result: GitResult): void => {
      checkReadResult(result, signal);
      output.end();
    })
    .catch((error: Error): void => {
      output.destroy(error);
    });

  let lines: Buffer[] = [];

  const reader: GitRecords = new GitRecords("\n", (line: Buffer): void => {
    lines.push(line);
  });

  try {
    const chunks: AsyncIterable<Buffer> = output;

    for await (const chunk of chunks) {
      signal.throwIfAborted();
      reader.data(chunk);
      if (lines.length) {
        yield lines;
        lines = [];
      }
    }

    reader.end();
  } finally {
    await command;
  }
}

export async function gitWrite(
  root: string,
  args: string[],
  signal: AbortSignal,
  options: WriteOptions = {},
) {
  const { stdout, stderr, code, error, started } = await runGit(root, args, signal, {
    kind: "write",
    options,
  });

  const result = {
    stdout: stdout.text(),
    stderr: stderr.text(),
    truncated: stdout.truncated || stderr.truncated,
  };

  if (signal.aborted || error || code !== 0) {
    const reason = asError(
      signal.aborted
        ? signal.reason
        : (error ?? new AppError("io_error", result.stderr.trim() || "Git command failed")),
    );

    throw OperationError.from(reason, started ? "unknown" : "failed", {
      ...result,
      exitCode: code,
    });
  }

  return result;
}

async function runGit(
  root: string,
  args: string[],
  signal: AbortSignal,
  request: GitRequest,
): Promise<GitResult> {
  const options: WriteOptions = request.kind === "lines" ? {} : request.options;
  const lineOutput: PassThrough | undefined = request.kind === "lines" ? request.output : undefined;

  const readOptions: ReadOptions | undefined =
    request.kind === "read" ? request.options : undefined;

  signal.throwIfAborted();
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", ...options.env };

  for (const name of Object.keys(env)) {
    const key: string = process.platform === "win32" ? name.toUpperCase() : name;

    // Only `git config` honors GIT_CONFIG. Reads must see the settings used by the write.
    if (repositoryEnvironment.has(key) || (request.kind === "read" && key === "GIT_CONFIG")) {
      delete env[name];
    }
  }

  const command = [
    "--no-pager",
    // Reads must not refresh the index, or our own reads would raise workspace change events.
    ...(request.kind === "write" ? [] : ["--no-optional-locks", "-c", "color.ui=false"]),
    ...args,
  ];

  let child;

  try {
    const executable = process.platform === "win32" ? await windowsExecutable("git", env) : "git";

    signal.throwIfAborted();

    child =
      process.platform === "win32"
        ? await spawnJob(executable, command, { cwd: root, env })
        : spawn(executable, command, {
            cwd: root,
            detached: true,
            env,
            stdio: ["pipe", "pipe", "pipe"],
          });
  } catch (error) {
    if (request.kind !== "write") {
      throw error;
    }

    const reason = asError(error);

    throw new OperationError(reason.code, reason.message, "failed");
  }

  const stdout = new BytePrefix(
    readOptions?.onData ? 0 : (readOptions?.maxBytes ?? agentLimits.resultBytes),
  );

  const stderr = new BytePrefix(32 * 1024);
  let error: unknown;
  let stopping: Promise<void> | undefined;
  let groupFailure = false;

  const groupError = (reason: unknown) => {
    error ??= reason;
    if (!groupFailure) {
      console.error("Git process group:", asError(reason).message);
    }

    groupFailure = true;
  };

  const stop = () => {
    if (child instanceof JobChild) {
      child.terminate();

      return;
    }

    if (child.pid && !stopping) {
      const pid = child.pid;

      stopping = stopGroup(
        pid,
        exited.then(() => waitForGroup(pid, groupError)),
        processGroupStopGraceMs,
        groupError,
      );
    }
  };

  const abort = (): void => {
    if (lineOutput) {
      child.stdout!.unpipe(lineOutput);
      child.stdout!.resume();
    }

    stop();
  };

  signal.addEventListener("abort", abort, { once: true });
  lineOutput?.once("close", abort);

  const exited =
    child instanceof JobChild
      ? child.exited.then((result) => result.code)
      : new Promise<number | null>((resolve) => {
          child.on("error", (reason) => {
            error ??= reason;
            if (!child.pid) {
              resolve(null);
            } else {
              stop();
            }
          });

          child.once("exit", (code) => {
            if (code === null) {
              stop();
            }

            resolve(code);
          });
        });

  child.stdin!.on("error", (reason: NodeJS.ErrnoException) => {
    if (reason.code !== "EPIPE") {
      error = reason;
      stop();
    }
  });

  const consumeOutput = (chunk: Buffer): void => {
    if (error || stdout.truncated) {
      return;
    }

    try {
      if (readOptions?.onData) {
        readOptions.onData(chunk);
      } else {
        stdout.append(chunk);
        if (stdout.truncated && readOptions) {
          if (!readOptions.truncate) {
            error = new AppError("limit_exceeded", "Git output exceeds the size limit");
          }

          stop();
        }
      }
    } catch (reason) {
      error = reason;
      stop();
    }
  };

  if (lineOutput) {
    // EOF for line readers includes Git's exit status and stderr.
    child.stdout!.pipe(lineOutput, { end: false });
  } else {
    child.stdout!.on("data", consumeOutput);
  }

  child.stderr!.on("data", (chunk: Buffer) => stderr.append(chunk));

  const output = Promise.all(
    [child.stdout!, child.stderr!].map(
      (stream) =>
        new Promise<void>((resolve) => {
          stream.once("end", resolve);

          stream.once("error", (reason) => {
            error ??= reason;
            stop();
          });

          stream.once("close", () => {
            if (!stream.readableEnded) {
              error ??= new AppError("io_error", "Git output closed before EOF");
            }

            resolve();
          });
        }),
    ),
  );

  if (options.input === undefined) {
    child.stdin!.end();
  } else {
    child.stdin!.end(options.input);
  }

  if (signal.aborted) {
    abort();
  }

  const code = await exited;

  if (child instanceof JobChild) {
    await child.empty;
  }

  // A line reader may pause one command while consuming another. Resume timing on drain or unpipe.
  const drainTimer: NodeJS.Timeout = setTimeout((): void => {
    if (!child.stdout!.readableEnded && lineOutput?.writableNeedDrain && !signal.aborted) {
      return;
    }

    if (!child.stdout!.readableEnded || !child.stderr!.readableEnded) {
      error ??= new AppError(
        "io_error",
        "Git output pipes did not close after the main process exited",
      );

      child.stdout!.destroy();
      child.stderr!.destroy();
    }
  }, outputDrainTimeoutMs);

  const resumeDrainTimer = (): void => {
    drainTimer.refresh();
  };

  lineOutput?.on("drain", resumeDrainTimer);
  lineOutput?.once("unpipe", resumeDrainTimer);

  try {
    await output;
  } finally {
    clearTimeout(drainTimer);
    lineOutput?.off("drain", resumeDrainTimer);
    lineOutput?.off("unpipe", resumeDrainTimer);
    lineOutput?.off("close", abort);
    signal.removeEventListener("abort", abort);
    child.stdin!.destroy();
  }

  // Cancellation or a stream error can start cleanup during output draining.
  await stopping;

  return { stdout, stderr, code, error, started: !!child.pid };
}

export async function readAfterWrite<T>(known: object, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    const reason = asError(error);

    throw new OperationError(
      reason.code,
      `Write completed, but the result could not be read: ${reason.message}`,
      "unknown",
      known,
    );
  }
}

export function gitProgressError(error: unknown, progressed: boolean, result: object) {
  const reason: ReturnType<typeof asError> = asError(error);
  let outcome: OperationError["outcome"];

  if (progressed) {
    outcome = "partial";
  } else if (error instanceof OperationError) {
    outcome = error.outcome;
  } else {
    outcome = "failed";
  }

  return OperationError.from(reason, outcome, {
    ...(error instanceof OperationError && typeof error.result === "object" ? error.result : {}),
    ...result,
  });
}

export async function gitHash(root: string, args: string[], signal: AbortSignal) {
  const hash = createHash("sha256");

  await gitRead(root, args, signal, {
    onData: (chunk) => {
      hash.update(chunk);
    },
  });

  return hash.digest("hex");
}
