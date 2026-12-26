import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync, statSync, fstatSync, type BigIntStats } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { finished } from "node:stream/promises";
import { AppError, OperationError, limits, type TerminalEndedResult } from "../protocol/index.js";
import type { CreateTerminal } from "../protocol/ipc.js";
import { nativeDirectory } from "../node/paths.js";
import { shellQuote } from "../template.js";
import { BytePrefix } from "../node/buffers.js";
import { JobChild, spawnJob } from "../windows/job.js";

export const tmuxSession = "kiteline";
export const msysDirectory = resolve(nativeDirectory, "msys");
export const tmuxBinary =
  process.platform === "win32"
    ? resolve(msysDirectory, "usr/bin/tmux.exe")
    : resolve(nativeDirectory, "bin/tmux");
export const ptyBridgeBinary =
  process.platform === "win32"
    ? resolve(msysDirectory, "usr/bin/pty-bridge.exe")
    : resolve(nativeDirectory, "bin/pty-bridge");
export const terminfoDirectory =
  process.platform === "win32"
    ? resolve(msysDirectory, "usr/share/terminfo")
    : resolve(nativeDirectory, "share/terminfo");

export function sessionFiles(directory: string) {
  return {
    socket: join(directory, "tmux.sock"),
    pendingConfig: join(directory, "tmux.conf.pending"),
    config: join(directory, "tmux.conf"),
    paneLaunch: join(directory, "pane.json"),
    paneExit: join(directory, "pane.exit"),
    launchAllowed: join(directory, "pane.allowed"),
    launchRejected: join(directory, "pane.rejected"),
  };
}

export function msysPath(path: string) {
  return path.replaceAll("\\", "/");
}

export function tmuxAttachArgs(socket: string) {
  return [
    ...(process.platform === "win32" ? ["-N"] : []),
    "-S",
    process.platform === "win32" ? msysPath(socket) : socket,
    "attach-session",
    "-E",
    "-t",
    tmuxSession,
  ];
}

export function shellWords(args: string[]) {
  return args.map(shellQuote).join(" ");
}

export const nodeEnvironmentKeys = [
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "NODE_ICU_DATA",
  "NODE_REDIRECT_WARNINGS",
  "NODE_V8_COVERAGE",
  "OPENSSL_CONF",
];
export function internalNodeEnvironment() {
  const environment = { ...process.env };

  for (const key of Object.keys(environment)) {
    if (nodeEnvironmentKeys.includes(key.toUpperCase())) {
      delete environment[key];
    }
  }

  return environment;
}

export const terminalIdentityEnvironmentNames = {
  workspaceId: "KITELINE_WORKSPACE_ID",
  sessionId: "KITELINE_SESSION_ID",
} as const;

type TerminalIdentityEnvironmentName =
  (typeof terminalIdentityEnvironmentNames)[keyof typeof terminalIdentityEnvironmentNames];

export function terminalIdentityEnvironment(
  options: Pick<CreateTerminal, "workspaceId" | "sessionId">,
): Record<TerminalIdentityEnvironmentName, string> {
  return {
    [terminalIdentityEnvironmentNames.workspaceId]: options.workspaceId,
    [terminalIdentityEnvironmentNames.sessionId]: options.sessionId,
  };
}

export function tmuxEnvironment() {
  if (process.platform === "win32") {
    const environment = internalNodeEnvironment();

    for (const key of Object.keys(environment)) {
      if (
        /^(PATH|SHELL|TERM|TERMINFO|TERMINFO_DIRS|TMUX|MSYS|MSYS2_ARG_CONV_EXCL|MSYS2_ENV_CONV_EXCL|LC_ALL|BASH_ENV|ENV|SHELLOPTS|BASHOPTS)$/i.test(
          key,
        )
      ) {
        delete environment[key];
      }
    }

    return {
      ...environment,
      PATH: `${resolve(msysDirectory, "usr/bin")};${process.env.SystemRoot}\\System32;${process.env.SystemRoot}`,
      SHELL: "/usr/bin/bash",
      TERM: "xterm-256color",
      TERMINFO: "/usr/share/terminfo",
      LC_ALL: "C.UTF-8",
      MSYS: "noglob",
      MSYS2_ARG_CONV_EXCL: "*",
      MSYS2_ENV_CONV_EXCL: "*",
    };
  }

  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    TERMINFO_DIRS:
      [
        terminfoDirectory,
        process.platform === "linux" ? `${terminfoDirectory}-legacy` : undefined,
        process.env.TERMINFO_DIRS,
      ]
        .filter(Boolean)
        .join(":") + ":",
  };

  delete environment.TMUX;

  return environment;
}

export function terminalPreset(
  options: Pick<CreateTerminal, "cols" | "rows" | "historyLines">,
): string {
  // tmux 3.4 evicts one tenth of a full history at once.
  const historyLimit = Math.ceil(options.historyLines / 0.9);

  return [
    ...(process.platform === "win32" ? ["set -g default-shell /usr/bin/bash"] : []),
    "set -g status off",
    "set -g scroll-on-clear off",
    "set -g window-size latest",
    "set -g default-terminal tmux-256color",
    `set -g history-limit ${historyLimit}`,
    `set -g default-size ${options.cols}x${options.rows}`,
    "set -g remain-on-exit on",
    // A nonempty exit banner scrolls the last program row out of view.
    'set -g remain-on-exit-format ""',
    "set -g mouse on",
    "set -g allow-passthrough off",
    "set -g program-status on",
    "set -g set-clipboard external",
    "unbind-key -a -T prefix",
    "bind-key -T prefix C-b send-prefix",
    "bind-key -T prefix d detach-client",
    "bind-key -T prefix [ copy-mode",
    "bind-key -T prefix ] paste-buffer -p",
    "bind-key -T root MouseDown3Pane send-keys -M",
    "unbind-key -T root M-MouseDown3Pane",
    "",
  ].join("\n");
}

export interface PaneLaunch {
  workspacePath: string;
  workspaceIdentity: string;
  workspaceRoot?: CreateTerminal["workspaceRoot"];
  shell: string;
  args: string[];
  environment?: NodeJS.ProcessEnv;
}

export function includesDirectory(root: string, directory: string): boolean {
  const path = relative(root, directory);

  return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

export function workspaceIdentity(path: string | number | BigIntStats): string {
  let stat: BigIntStats;

  if (typeof path === "number") {
    stat = fstatSync(path, { bigint: true });
  } else if (typeof path === "string") {
    stat = statSync(path, { bigint: true });
  } else {
    stat = path;
  }

  if (!stat.isDirectory()) {
    throw new AppError("invalid_argument", "Terminal workspace is not a directory");
  }

  return `${stat.dev}:${stat.ino}`;
}

export async function writePaneLaunch(options: CreateTerminal, workspace: number): Promise<void> {
  const windows = process.platform === "win32";
  const { paneLaunch } = sessionFiles(dirname(options.socket));
  const args = windows ? ["-NoLogo"] : [options.command === undefined ? "-l" : "-lc"];

  if (options.command !== undefined) {
    if (windows) {
      args.push("-Command", options.command);
    } else {
      args.push(options.command);
    }
  }

  const launch: PaneLaunch = {
    shell: options.program?.executable ?? options.shell,
    args: options.program?.args ?? args,
    workspaceRoot: options.workspaceRoot,
    workspacePath: options.workspacePath,
    workspaceIdentity: workspaceIdentity(workspace),
    environment: windows ? { ...process.env, ...terminalIdentityEnvironment(options) } : undefined,
  };

  await writeFile(paneLaunch, JSON.stringify(launch), { mode: 0o600, flag: "wx" });
}

export const paneLauncher = resolve(import.meta.dirname, "pane.js");

export function paneCommand(socket: string): string[] {
  const command = [process.execPath, paneLauncher, sessionFiles(dirname(socket)).paneLaunch];

  return process.platform === "win32" ? command.map(msysPath) : command;
}

export async function writePendingTerminalConfig(
  options: CreateTerminal,
  workspace: number,
): Promise<void> {
  const { pendingConfig } = sessionFiles(dirname(options.socket));

  await writePaneLaunch(options, workspace);
  await writeFile(pendingConfig, terminalPreset(options), { mode: 0o600, flag: "wx" });
}

export function tmuxServerMissing(
  error: unknown,
  options: { socketExpected?: boolean } = {},
): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  if (/^no server running on |\(Connection refused\)$/.test(error.message)) {
    return true;
  }

  // A missing path is inconclusive once we know a POSIX server created its socket.
  return !options.socketExpected && error.message.endsWith("(No such file or directory)");
}

class TmuxClientInterrupted extends AppError {
  constructor(signal: NodeJS.Signals) {
    super("command_failed", `tmux exited with signal ${signal}`);
  }
}

type TmuxCommand =
  | { deadline?: AbortSignal; input?: undefined; outputLimit?: number; mode?: "control" }
  | { deadline: AbortSignal; input: Uint8Array; cancelInput: AbortSignal };

function waitForTmuxClient(
  child: ChildProcessWithoutNullStreams,
  options: TmuxCommand,
): Promise<number | null> {
  return new Promise<number | null>((resolve, reject) => {
    let failure: Error | undefined;

    // A stopped input client cannot act on SIGTERM. Its own deadline still bounds the wait.
    const forceExit = (): void => {
      child.kill("SIGKILL");
    };

    if (options.input) {
      options.deadline.addEventListener("abort", forceExit, { once: true });
    }

    child.once("error", (error: Error): void => {
      failure = error;
    });

    child.once("exit", (_code: number | null, signal: NodeJS.Signals | null): void => {
      if (signal) {
        failure ??= new TmuxClientInterrupted(signal);
      }

      if (failure) {
        // tmux passes these pipes to its server, which can keep them open after the client exits.
        child.stdout.destroy();
        child.stderr.destroy();
      }
    });

    // Abort can emit error before the client exits. Input capacity stays in use until close.
    child.once("close", (code: number | null): void => {
      options.deadline?.removeEventListener("abort", forceExit);
      if (failure) {
        reject(failure);
      } else {
        resolve(code);
      }
    });

    child.stdin.end(options.input);
  });
}

// MSYS control clients block on a plain pipe, including one-shot captures.
export function spawnWindowsControl(
  socket: string,
  args: string[],
  cwd?: string,
): Promise<JobChild> {
  const command = [msysPath(tmuxBinary), "-N", "-S", msysPath(socket), "-C", ...args];

  return spawnJob(
    join(msysDirectory, "usr/bin/script.exe"),
    [
      "-qef",
      "-E",
      "never",
      "-c",
      "/usr/bin/stty raw -echo && exec " + shellWords(command),
      "/dev/null",
    ],
    { cwd, env: tmuxEnvironment() },
  );
}

export async function tmux(
  socket: string,
  args: string[],
  options: TmuxCommand = {},
): Promise<string> {
  let child;

  const signal: AbortSignal | undefined = options.input
    ? AbortSignal.any([options.cancelInput, options.deadline])
    : options.deadline;

  signal?.throwIfAborted();
  const control = !options.input && options.mode === "control";

  if (process.platform === "win32") {
    if (control) {
      child = await spawnWindowsControl(socket, args);
    } else {
      child = await spawnJob(tmuxBinary, ["-N", "-S", msysPath(socket), ...args], {
        env: tmuxEnvironment(),
      });
    }
  } else {
    child = spawn(tmuxBinary, ["-S", socket, ...(control ? ["-C"] : []), ...args], {
      env: { ...tmuxEnvironment(), LC_ALL: "C.UTF-8" },
      stdio: "pipe",
      signal,
      killSignal: options.input ? "SIGTERM" : "SIGKILL",
    });
  }

  const outputLimit = options.input
    ? limits.controlMessageBytes
    : (options.outputLimit ?? limits.controlMessageBytes);

  const stdout: Buffer[] = [];
  const stderr = new BytePrefix(8192);
  let outputBytes = 0;

  child.stdout!.on("data", (data: Buffer) => {
    outputBytes += data.length;
    if (outputBytes <= outputLimit) {
      stdout.push(data);
    }
  });

  child.stderr!.on("data", (data: Buffer) => {
    stderr.append(data);
  });

  child.stdin!.on("error", () => {});
  let code: number | null;

  if (child instanceof JobChild) {
    const job = child;

    const drained = Promise.all([
      finished(job.stdout!, { writable: false, cleanup: true }),
      finished(job.stderr!, { writable: false, cleanup: true }),
    ]);

    void drained.catch(() => {});
    const stop = () => job.terminate();

    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) {
      stop();
    }

    job.stdin!.end(options.input ?? Buffer.alloc(0));
    try {
      ({ code } = await job.exited);
    } finally {
      await job.stop();
      signal?.removeEventListener("abort", stop);
      await drained;
    }

    signal?.throwIfAborted();
  } else {
    code = await waitForTmuxClient(child, options);
  }

  if (outputBytes > outputLimit) {
    throw new AppError("limit_exceeded", "tmux output exceeds the size limit");
  }

  if (code !== 0) {
    throw new AppError("command_failed", stderr.text().trim() || `tmux exited ${code}`);
  }

  return Buffer.concat(stdout).toString();
}

export type PaneLife = { alive: true; exitCode: null } | { alive: false; exitCode: number | null };

export function readPaneLife(socket: string, value: string): PaneLife | undefined {
  const match = /^([01])(?: (\d*))?$/.exec(value.trimEnd());

  if (!match) {
    return;
  }

  if (match[1] === "0") {
    return { alive: true, exitCode: null };
  }

  let exitCode: number | null = null;

  if (process.platform === "win32") {
    // The wrapper publishes the complete DWORD before the pane exits.
    try {
      exitCode = readFileSync(sessionFiles(dirname(socket)).paneExit).readUInt32LE();
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        console.error("Could not read the terminal exit code:", error);
      }
    }
  } else if (match[2]) {
    const status = Number(match[2]);

    if (Number.isInteger(status) && status <= 0xffffffff) {
      exitCode = status;
    }
  }

  return { alive: false, exitCode };
}

export async function killTerminalServer(
  socket: string,
  signal: AbortSignal,
): Promise<Pick<TerminalEndedResult, "exitCode" | "explicit">> {
  let output: string;

  if (signal.aborted) {
    throw new AppError("timeout", "The deadline expired before tmux termination could start");
  }

  try {
    output = await tmux(
      socket,
      ["list-panes", "-a", "-F", "#{pane_dead} #{pane_dead_status}", ";", "kill-server"],
      { deadline: signal },
    );
  } catch (error) {
    // tmux can execute a queued kill-server after its client has gone away.
    if (error instanceof TmuxClientInterrupted) {
      throw OperationError.from(error, "unknown");
    }

    if (signal.aborted) {
      throw new OperationError(
        "timeout",
        "Could not confirm tmux termination before the deadline",
        "unknown",
      );
    }

    throw error;
  }

  const state = readPaneLife(socket, output);

  if (!state) {
    throw new AppError("io_error", "Could not read the terminal state before ending it");
  }

  return { exitCode: state.exitCode, explicit: state.alive };
}
