import { agentLimits } from "../limits.js";
import { spawn } from "node:child_process";
import {
  AppError,
  asError,
  OperationError,
  type GitOutput,
  type GitWriteFailure,
} from "@kiteline/shared/protocol";
import { BytePrefix } from "@kiteline/shared/node/buffers";
import { stopGroup, waitForGroup } from "../process-group.js";
import { JobChild, spawnJob } from "@kiteline/shared/windows/job";
import { windowsExecutable } from "../tools.js";
import { jsonStringPrefix } from "./format.js";

interface CommandOptions {
  input?: Buffer | string;
  env?: NodeJS.ProcessEnv;
}

type ReadOptions = CommandOptions & {
  allowedCodes?: number[];
} & (
    | { maxBytes?: number; truncate?: boolean; onData?: never }
    | { onData: (data: Buffer) => void; maxBytes?: never; truncate?: never }
  );

type GitRequest =
  | { kind: "read"; options: ReadOptions }
  | { kind: "write"; options: CommandOptions };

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

// A 1 MiB reply can include 512 KiB of changed paths and two 32 KiB diagnostics
// (stderr and the error message), each expanding sixfold in JSON.
const writeStdoutJsonBytes: number = 96 * 1024;
const stderrBytes: number = 32 * 1024;

export async function gitRead(
  root: string,
  args: string[],
  signal: AbortSignal,
  options: ReadOptions = {},
): Promise<GitReadResult> {
  const { stdout, stderr, code, error }: GitResult = await runGit(root, args, signal, {
    kind: "read",
    options,
  });

  signal.throwIfAborted();
  if (error) {
    throw error;
  }

  const allowedCodes: number[] = options.allowedCodes ?? [0];

  if (!stdout.truncated && !allowedCodes.includes(code ?? -1)) {
    throw new AppError("io_error", stderr.text().trim() || "Git command failed", {
      exitCode: code,
    });
  }

  return {
    bytes: stdout.bytes,
    text: stdout.text(),
    truncated: stdout.truncated || stderr.truncated,
    code,
  };
}

export async function gitWrite(
  root: string,
  args: string[],
  signal: AbortSignal,
  options: CommandOptions = {},
): Promise<GitOutput> {
  const { stdout, stderr, code, error, started } = await runGit(root, args, signal, {
    kind: "write",
    options,
  });

  const text: string = stdout.text();
  const prefix: string = jsonStringPrefix(text, writeStdoutJsonBytes);

  const result: GitOutput = {
    stdout: prefix,
    stderr: stderr.text(),
    truncated: stdout.truncated || stderr.truncated || prefix.length < text.length,
  };

  if (error || code !== 0) {
    const failure: unknown =
      error ?? new AppError("io_error", result.stderr.trim() || "Git command failed");

    throw OperationError.from(asError(failure), started ? "unknown" : "failed", {
      ...result,
      exitCode: code,
    } satisfies GitWriteFailure);
  }

  return result;
}

async function runGit(
  root: string,
  args: string[],
  signal: AbortSignal,
  request: GitRequest,
): Promise<GitResult> {
  const options: CommandOptions = request.options;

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

  const stderr: BytePrefix = new BytePrefix(stderrBytes);
  let error: unknown;
  let stopping: Promise<void> | undefined;
  let writeExited: boolean = false;
  let groupFailure = false;

  const groupError = (reason: unknown): void => {
    error ??= reason;
    if (!groupFailure) {
      console.error("Git process group:", asError(reason).message);
    }

    groupFailure = true;
  };

  const stop = (reason?: unknown): void => {
    if (writeExited) {
      return;
    }

    error ??= reason;

    if (child instanceof JobChild) {
      stopping ??= child.stop();

      return;
    }

    if (child.pid && !stopping) {
      const pid = child.pid;

      stopping = stopGroup(
        pid,
        async (mayCheckForZombies): Promise<void> => {
          await exited;
          await waitForGroup(pid, groupError, mayCheckForZombies);
        },
        processGroupStopGraceMs,
        groupError,
      );
    }
  };

  const abort = (): void => stop();

  signal.addEventListener("abort", abort, { once: true });

  const exited =
    child instanceof JobChild
      ? child.exited.then((result) => result.code)
      : new Promise<number | null>((resolve) => {
          child.on("error", (reason: Error): void => {
            stop(reason);
            if (!child.pid) {
              resolve(null);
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
      stop(reason);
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
      stop(reason);
    }
  };

  child.stdout!.on("data", consumeOutput);
  child.stderr!.on("data", (chunk: Buffer) => stderr.append(chunk));

  const output = Promise.all(
    [child.stdout!, child.stderr!].map(
      (stream) =>
        new Promise<void>((resolve) => {
          stream.once("end", resolve);
          stream.once("close", resolve);

          stream.once("error", stop);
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

  const code: number | null = await exited;

  // A helper can keep the pipes open after Git reports success or failure.
  // A numeric status after we started termination is not Git's own verdict.
  writeExited = request.kind === "write" && code !== null && !stopping;

  const drainTimer: NodeJS.Timeout = setTimeout((): void => {
    child.stdout!.destroy();
    child.stderr!.destroy();
  }, outputDrainTimeoutMs);

  try {
    await output;
  } finally {
    clearTimeout(drainTimer);
    signal.removeEventListener("abort", abort);
    child.stdin!.destroy();
  }

  await stopping;

  if (request.kind === "write") {
    stdout.truncated ||= !child.stdout!.readableEnded;
    stderr.truncated ||= !child.stderr!.readableEnded;
  }

  if (!writeExited) {
    if (signal.aborted) {
      error = signal.reason;
    } else if (!child.stdout!.readableEnded || !child.stderr!.readableEnded) {
      error ??= new AppError("io_error", "Git output pipes did not close cleanly");
    }
  }

  if (child instanceof JobChild) {
    // Keep tracking background helpers such as fsmonitor without delaying agent shutdown.
    child.releaseStreamsAndUnref();
  }

  return {
    stdout,
    stderr,
    code: request.kind === "write" && !writeExited ? null : code,
    error,
    started: !!child.pid,
  };
}

export function gitProgressError(
  error: unknown,
  { progressed, result }: { progressed: boolean; result: GitWriteFailure },
): OperationError {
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
