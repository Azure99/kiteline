import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { rename } from "node:fs/promises";
import { dirname } from "node:path";
import { finished } from "node:stream/promises";
import type { Readable, Writable } from "node:stream";
import { AppError, asError, limits, type KitelineError } from "@kiteline/shared/protocol";
import { readLines } from "@kiteline/shared/protocol/stdio";
import { BytePrefix } from "@kiteline/shared/node/buffers";
import {
  spawnWindowsControl,
  paneCommand,
  msysPath,
  readPaneLife,
  sessionFiles,
  terminalIdentityEnvironment,
  tmux,
  tmuxBinary,
  tmuxEnvironment,
  tmuxSession,
  type PaneLife,
} from "@kiteline/shared/terminal/node";
import type { JobChild } from "@kiteline/shared/windows/job";
import {
  recorderStartupCheckFailed,
  type TerminalSource,
  type TerminalIdentity,
} from "@kiteline/shared/protocol/ipc";

const launchCheckIntervalMs = 10;
const windowsControlInputBytes = 256;

class ControlDisconnected extends Error {}

function configurationError(line: string): AppError | undefined {
  if (!/^%config-error(?: |$)/.test(line)) {
    return;
  }

  return new AppError(recorderStartupCheckFailed, `tmux configuration failed: ${line}`);
}

interface Pending {
  resolve: (result: string[]) => void;
  reject: (error: Error) => void;
  cancel: () => void;
  // A failed setup check or rejected capture command faults the ordered
  // stream. A projection error after a successful capture affects one reader.
  consumeReply?: (lines: string[]) => void;
  capture?: boolean;
}

interface ControlEvents {
  output: (data: Buffer) => void;
  resize: (cols: number, rows: number) => void;
  report: (code: number, body: string) => void;
  dead: (code: number | null) => void;
  fault: (error: Error) => void;
}

export function decodeOutput(value: Buffer) {
  const backslashByte = 0x5c;
  const result = Buffer.allocUnsafe(value.length);
  let length = 0;

  for (let index = 0; index < value.length; index++) {
    if (value[index] === backslashByte) {
      if (index + 3 >= value.length) {
        throw new Error("Invalid tmux output escape");
      }

      // tmux writes a single byte as three octal digits, from 000 through 377.
      const first = value[index + 1]!;
      const second = value[index + 2]!;
      const third = value[index + 3]!;

      if (first < 48 || first > 51 || second < 48 || second > 55 || third < 48 || third > 55) {
        throw new Error("Invalid tmux output escape");
      }

      result[length++] = ((first - 48) << 6) | ((second - 48) << 3) | (third - 48);
      index += 3;
    } else {
      result[length++] = value[index]!;
    }
  }

  return result.subarray(0, length);
}

export class Control {
  readonly epoch = randomUUID();
  private child?: ChildProcessWithoutNullStreams;
  private job?: JobChild;
  private stdin?: Writable;
  private starting?: Promise<TerminalIdentity>;
  private stopped?: Promise<void>;
  private pending: Pending[] = [];
  private block?: { guard: string; lines: string[]; bytes: number; pending: Pending };
  private stderr = new BytePrefix(8192);
  private startup: "checking" | "subscribed" | "query-replied" | "ready" = "checking";
  private startupWriteError?: ControlDisconnected;
  private initialDeath?: number | null;
  identity?: TerminalIdentity;
  private stdout?: Readable;
  private abort = new AbortController();
  private get disposed(): boolean {
    return this.abort.signal.aborted;
  }

  get signal() {
    return this.abort.signal;
  }

  get spawnedControlClient(): boolean {
    return this.child?.pid !== undefined || this.job !== undefined;
  }

  schedule = (run: () => void) => {
    const timer = setTimeout(run, this.timeout);

    return () => clearTimeout(timer);
  };

  constructor(
    private options: TerminalSource,
    private events: ControlEvents,
    private timeout: number,
  ) {}

  start(): Promise<TerminalIdentity> {
    return (this.starting ??= this.completeStartup());
  }

  private async completeStartup(): Promise<TerminalIdentity> {
    try {
      await this.startClientAndCheckPane();
      if (this.startupWriteError) {
        this.dispose(this.startupWriteError);
      }
    } catch (error) {
      this.dispose(error instanceof Error ? error : new Error(String(error)));
    }

    if (this.options.type === "create" && this.identity) {
      if (this.startup === "query-replied" || this.initialDeath !== undefined) {
        await this.waitForLaunch();
      }
    }

    // The connection can close after the last query, including while the launcher checks cwd.
    const failure: unknown = this.signal.reason;

    if (failure !== undefined && !(failure instanceof ControlDisconnected)) {
      if (!this.startupWriteError) {
        throw failure;
      }

      const { code, message, details }: KitelineError = asError(failure);

      throw new AppError(code, `${message}; ${this.startupWriteError.message}`, details);
    }

    const disconnect: ControlDisconnected | undefined = this.startupWriteError ?? failure;

    if (!this.identity) {
      throw disconnect;
    }

    if (disconnect) {
      if (this.options.type !== "create") {
        throw disconnect;
      }

      if (this.startup !== "query-replied" && this.initialDeath === undefined) {
        throw disconnect;
      }
    }

    this.startup = "ready";
    if (this.initialDeath !== undefined) {
      this.events.dead(this.initialDeath);
    } else if (disconnect) {
      this.events.fault(disconnect);
    }

    return this.identity;
  }

  private async waitForLaunch(): Promise<void> {
    const files = sessionFiles(dirname(this.options.socket));
    const deadline = AbortSignal.timeout(this.timeout);

    while (!existsSync(files.launchAllowed)) {
      if (this.disposed && !(this.signal.reason instanceof ControlDisconnected)) {
        throw this.signal.reason;
      }

      if (existsSync(files.launchRejected)) {
        throw new AppError(
          recorderStartupCheckFailed,
          "Terminal workspace directory changed before launch",
        );
      }

      if (this.initialDeath !== undefined || deadline.aborted) {
        throw new AppError(
          recorderStartupCheckFailed,
          "The terminal launcher did not confirm the workspace directory",
        );
      }

      await delay(launchCheckIntervalMs);
    }
  }

  private async startClientAndCheckPane(): Promise<void> {
    const o = this.options;
    const creating = o.type === "create";
    const { config, pendingConfig } = sessionFiles(dirname(o.socket));

    if (creating && process.platform !== "win32") {
      // Claim the config before spawning tmux so the agent can check an interrupted handoff.
      await rename(pendingConfig, config);
    }

    if (this.disposed) {
      throw new AppError("cancelled", "Terminal creation interrupted");
    }

    const started = this.expect(
      creating
        ? (lines) => {
            // Prestarted tmux can report config errors inside new-session's successful reply.
            for (const line of lines.slice(1)) {
              const error = configurationError(line);

              if (error) {
                throw error;
              }
            }
          }
        : undefined,
    );

    void started.catch(() => {});

    const command = creating
      ? [
          "new-session",
          "-f",
          "flow-control",
          "-P",
          "-F",
          "#{pane_id} #{window_id}",
          "-s",
          tmuxSession,
          "-x",
          String(o.cols),
          "-y",
          String(o.rows),
          // tmux removes one escape before a trailing argv semicolon.
          ...paneCommand(o.socket).map((value) => value.replace(/;$/, "\\;")),
        ]
      : ["attach-session", "-f", "flow-control", "-E", "-t", tmuxSession];

    if (!creating) {
      this.identity = o;
    }

    let stdout;
    let stderr;

    if (process.platform === "win32") {
      this.job = await spawnWindowsControl(
        o.socket,
        ["-f", msysPath(config), "-u", ...command],
        creating ? o.workspacePath : undefined,
      );

      const job = this.job;

      this.stdin = job.stdin!;
      stdout = job.stdout!;
      stderr = job.stderr!;

      const drained = Promise.all([
        finished(stdout, { writable: false, cleanup: true }),
        finished(stderr, { writable: false, cleanup: true }),
      ]);

      void drained.catch(() => {});

      this.stopped = (async () => {
        await job.exited;
        await job.stop();
        await drained;
        this.reportConnectionClosed();
      })().catch((error: unknown) =>
        this.fail(error instanceof Error ? error : new Error(String(error))),
      );
    } else {
      this.child = spawn(tmuxBinary, ["-S", o.socket, "-f", config, "-u", "-C", ...command], {
        // -c expands tmux formats; the new private server inherits this literal cwd.
        cwd: creating ? o.workspacePath : undefined,
        env: { ...tmuxEnvironment(), ...(creating ? terminalIdentityEnvironment(o) : {}) },
        stdio: "pipe",
      });

      this.stdin = this.child.stdin;
      stdout = this.child.stdout;
      stderr = this.child.stderr;
      this.child.on("error", (error) => this.fail(error));

      this.stopped = new Promise<void>((resolve) => {
        this.child!.on("close", () => {
          this.reportConnectionClosed();
          resolve();
        });
      });
    }

    this.stdin.on("error", (error: Error): void => {
      if (this.disposed) {
        return;
      }

      if (this.startup !== "ready") {
        // The pending command's reply or a startup rejection may still be in stdout.
        this.startupWriteError ??= new ControlDisconnected(error.message);

        return;
      }

      this.fail(error);
    });

    stderr.on("data", (data: Buffer) => {
      this.stderr.append(data);
    });

    this.stdout = stdout;

    readLines(
      stdout,
      (line) => this.line(line),
      (error) => this.fail(error),
    );

    if (this.disposed) {
      this.terminate();
      throw new AppError("cancelled", "Terminal creation interrupted");
    }

    const output = await started;

    const identity = creating
      ? output
      : await this.command(`display-message -p -t ${tmuxSession} '#{pane_id} #{window_id}'`);

    const match = /^(%\d+) (@\d+)$/.exec(identity[0] ?? "");

    if (!match) {
      throw new Error("tmux did not return the terminal identity");
    }

    this.identity = {
      socket: o.socket,
      paneId: match[1]!,
      windowId: match[2]!,
    };

    await this.command("display-message -p '#{client_flags}'", (flags) => {
      if (!flags[0]?.split(",").includes("flow-control")) {
        throw new AppError(
          recorderStartupCheckFailed,
          "tmux control client is missing the flow-control flag",
        );
      }
    });

    // tmux logs the full input argument even when it refuses the paste.
    await this.command("set-option -s message-limit 0");
    await this.command(`set-option -p -t ${this.identity.paneId} @kiteline-epoch ${this.epoch}`);

    await this.command(`refresh-client -B 'life:%*:${this.lifeFormat}'`, (): void => {
      this.startup = "subscribed";
    });

    await this.command(this.paneLifeCommand(this.identity.paneId), (lines: string[]): void => {
      this.startup = "query-replied";
      this.reportPaneExit(readPaneLife(this.options.socket, lines[0] ?? ""));
    });
  }

  async capture<T>(
    historyLines: number | "activity",
    read: (lines: string[]) => T,
    finalDeadline?: AbortSignal,
  ): Promise<T> {
    if (!this.identity || this.startup !== "ready") {
      throw new AppError("busy", "Terminal startup is incomplete");
    }

    const command = [
      "capture-pane",
      "-K",
      String(historyLines === "activity" ? 0 : historyLines),
      "-L",
      String(historyLines === "activity" ? 0 : limits.terminalReplayBytes),
      "-t",
      this.identity.paneId,
    ];

    try {
      this.signal.throwIfAborted();

      const result = new Promise<T>((resolve, reject) => {
        this.enqueueReply({
          capture: true,
          reject,
          resolve(lines) {
            // Read before the next output event. A projection error belongs
            // to this reader and must not take down the control connection.
            try {
              resolve(read(lines));
            } catch (error) {
              reject(error);
            }
          },
        });
      });

      this.stdin!.write(command.join(" ") + "\n");

      return await result;
    } catch (error) {
      if (!finalDeadline || !this.disposed) {
        throw error;
      }

      // A confirmed dead pane is immutable. Its control connection can fail
      // just after the exit message, while tmux still owns the final screen.
      const output = await tmux(this.identity.socket, command, {
        mode: "control",
        deadline: finalDeadline,
        outputLimit: limits.terminalReplayBytes,
      });

      const lines = output.split("\n");
      const end = lines.findIndex((line) => line.startsWith("%end "));

      if (!lines[0]?.startsWith("%begin ") || end < 0) {
        throw new AppError("io_error", "Incomplete final terminal snapshot");
      }

      return read(lines.slice(1, end));
    }
  }

  private scheduleCommandTimeout(): () => void {
    return this.schedule(() =>
      this.fail(new AppError("timeout", "tmux control command timed out")),
    );
  }

  private enqueueReply(reply: Omit<Pending, "cancel">): void {
    this.pending.push({ ...reply, cancel: this.scheduleCommandTimeout() });
  }

  private expect(consumeReply?: (lines: string[]) => void): Promise<string[]> {
    return new Promise<string[]>((resolve, reject) => {
      this.enqueueReply({ resolve, reject, consumeReply });
    });
  }

  command(value: string, consumeReply?: (lines: string[]) => void): Promise<string[]> {
    if (this.disposed) {
      return Promise.reject(new AppError("recording_unavailable", "Recording interrupted"));
    }

    if (this.startupWriteError) {
      return Promise.reject(this.startupWriteError);
    }

    const result = this.expect(consumeReply);

    this.stdin!.write(value + "\n");

    return result;
  }

  async inputCommand(command: string, bodyBytes: number): Promise<string> {
    if (process.platform !== "win32" || bodyBytes <= windowsControlInputBytes) {
      return (await this.command(command)).join("\n");
    }

    // Long lines can stall in the MSYS control PTY. The separate client reads a pipe.
    // source-file accepts EOF as a newline, so require a complete closing directive.
    const cancel = this.scheduleCommandTimeout();

    try {
      const output = await tmux(this.options.socket, ["source-file", "-"], {
        stdin: `%if 1\n${command}\n%endif`,
        deadline: this.signal,
      });

      const reply = /^([^\r\n]+)\r?\n$/.exec(output)?.[1];

      if (!reply) {
        throw new AppError("io_error", "Expected one complete tmux input reply");
      }

      return reply;
    } finally {
      cancel();
    }
  }

  async resize(cols: number, rows: number, signal?: AbortSignal) {
    if (!this.identity) {
      throw new AppError("busy", "Terminal is still being created");
    }

    // resize-window would switch to manual sizing and prevent other clients from taking over.
    await this.command(`select-window -t ${this.identity.windowId}`);
    signal?.throwIfAborted();
    await this.command(`refresh-client -C ${cols}x${rows}`);
  }

  private get lifeFormat(): string {
    return process.platform === "win32" ? "#{pane_dead}" : "#{pane_dead} #{pane_dead_status}";
  }

  private paneLifeCommand(paneId: string): string {
    return `display-message -p -t ${paneId} '${this.lifeFormat}'`;
  }

  async queryPaneLife(paneId: string): Promise<PaneLife | undefined> {
    const lines: string[] = await this.command(this.paneLifeCommand(paneId));

    return readPaneLife(this.options.socket, lines[0] ?? "");
  }

  get paneForExitCheck(): string | undefined {
    if (this.startup !== "ready" || this.disposed) {
      return;
    }

    return this.identity?.paneId;
  }

  private reportPaneExit(state: PaneLife | undefined): void {
    if (state && !state.alive) {
      if (this.startup === "ready") {
        this.events.dead(state.exitCode);
      } else if (this.startup !== "checking") {
        this.initialDeath = state.exitCode;
      }
    }
  }

  private readSubscribedPaneLife(text: string): PaneLife | undefined {
    const life: Record<string, string> | undefined =
      /^%subscription-changed life \$\d+ (?<windowId>@\d+) \d+ (?<paneId>%\d+) : (?<state>.*)$/.exec(
        text,
      )?.groups;

    if (!life?.state || !this.identity) {
      return;
    }

    if (life.windowId === this.identity.windowId && life.paneId === this.identity.paneId) {
      return readPaneLife(this.options.socket, life.state);
    }
  }

  private line(line: Buffer): void {
    if (this.disposed) {
      return;
    }

    const text = line.toString("utf8");

    if (this.block) {
      const block = this.block;

      if (text === `%end ${block.guard}` || text === `%error ${block.guard}`) {
        const error = text.startsWith("%error ")
          ? new AppError("command_failed", block.lines.join("\n"))
          : undefined;

        const required =
          this.startup !== "ready" || !!block.pending.consumeReply || !!block.pending.capture;

        if (error && required) {
          throw error;
        }

        block.pending.consumeReply?.(block.lines);

        this.block = undefined;
        block.pending.cancel();
        if (error) {
          block.pending.reject(error);
        } else {
          block.pending.resolve(block.lines);
        }
      } else {
        block.bytes += line.length;
        if (!block.pending.capture && block.bytes > limits.controlMessageBytes) {
          throw new AppError("limit_exceeded", "tmux command result exceeds the size limit");
        }

        block.lines.push(text);
      }

      return;
    }

    const configError = configurationError(text);

    if (configError) {
      throw configError;
    }

    const beginPrefix = "%begin ";

    if (text.startsWith(beginPrefix)) {
      const pending = this.pending.shift();

      if (!pending) {
        throw new Error("tmux command stream lost its request boundary");
      }

      this.block = { guard: text.slice(beginPrefix.length), lines: [], bytes: 0, pending };

      return;
    }

    const output = /^%output (%\d+) /.exec(text);

    if (output) {
      if (this.identity && output[1] !== this.identity.paneId) {
        throw new Error("An unexpected pane appeared in the managed terminal");
      }

      const data = decodeOutput(line.subarray(output[0].length));

      this.events.output(data);

      return;
    }

    if (text.startsWith("%layout-change ")) {
      const layout =
        /^%layout-change (?<windowId>@\d+) [^,]+,(?<cols>\d+)x(?<rows>\d+),0,0,(?<paneNumber>\d+) /.exec(
          text,
        )?.groups;

      if (
        !layout ||
        (this.identity &&
          (layout.windowId !== this.identity.windowId ||
            `%${layout.paneNumber}` !== this.identity.paneId))
      ) {
        throw new Error("Managed terminal layout changed");
      }

      this.events.resize(Number(layout.cols), Number(layout.rows));

      return;
    }

    const report = /^%pane-report (\d+) (.*)$/u.exec(text);

    if (report) {
      this.events.report(Number(report[1]), report[2]!);
    } else if (text.startsWith("%subscription-changed life ")) {
      this.reportPaneExit(this.readSubscribedPaneLife(text));
    } else if (/^%exit(?: |$)/.test(text)) {
      throw new ControlDisconnected(`Terminal recording interrupted: ${text}`);
    } else if (/^%(?:pause|continue|extended-output)(?: |$)/.test(text)) {
      throw new Error(`Terminal recording interrupted: ${text}`);
    }
  }

  private reportConnectionClosed(): void {
    this.fail(
      new ControlDisconnected(this.stderr.text().trim() || "tmux control connection closed"),
    );
  }

  private fail(error: Error): void {
    if (this.disposed) {
      return;
    }

    this.dispose(error);
    if (this.startup === "ready") {
      this.events.fault(error);
    }
  }

  dispose(error: Error = new Error("Control closed")): void {
    if (this.disposed) {
      return;
    }

    this.abort.abort(error);
    this.stdout?.resume();
    if (this.block) {
      this.block.pending.cancel();
      this.block.pending.reject(error);
      this.block = undefined;
    }

    for (const pending of this.pending.splice(0)) {
      pending.cancel();
      pending.reject(error);
    }

    this.terminate();
  }

  private terminate() {
    this.job?.terminate();
    this.child?.kill("SIGTERM");
  }

  forceClose(error: Error): void {
    // SIGTERM waits for the server, which also holds the other end of the control output pipe.
    this.child?.kill("SIGKILL");
    this.child?.stdout.destroy();
    this.child?.stderr.destroy();
    this.dispose(error);
  }

  async close(): Promise<void> {
    this.dispose();
    await this.starting?.catch(() => {});
    await this.stopped;
    this.stdin?.destroy();
  }
}
