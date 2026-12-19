import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { finished } from "node:stream/promises";
import type { Readable, Writable } from "node:stream";
import { AppError, asError, limits, type KitelineError } from "@kiteline/shared/protocol";
import { readLines } from "@kiteline/shared/protocol/stdio";
import { BytePrefix } from "@kiteline/shared/node/buffers";
import {
  msysDirectory,
  msysPath,
  readPaneLife,
  sessionFiles,
  shellWords,
  terminalIdentityEnvironment,
  tmuxBinary,
  tmuxEnvironment,
  tmuxSession,
  type PaneLife,
} from "@kiteline/shared/terminal/node";
import { paneCommand } from "@kiteline/shared/terminal/windows";
import { spawnJob, type JobChild } from "@kiteline/shared/windows/job";
import {
  recorderStartupCheckFailed,
  type TerminalSource,
  type TerminalIdentity,
} from "@kiteline/shared/protocol/ipc";

const linuxPaneOomScoreAdjustment = 500;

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
  // Runs before later pane events. A failed check or capture-group member faults Control;
  // its block stays pending until dispose rejects it too.
  consumeReply?: (lines: string[]) => void;
}

interface CapturedScreen {
  cols: number;
  rows: number;
  data: string;
}

interface ControlEvents {
  output: (data: Buffer) => void;
  resize: (cols: number, rows: number) => void;
  restore: (screen: CapturedScreen) => void;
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
  // Pane events before the capture reply are already in the captured screen; later ones must
  // reach the model.
  private captured: boolean;
  identity?: TerminalIdentity;
  paused = false;
  private stdout?: Readable;
  private resumed = new Set<() => void>();
  private deadlines = new Set<{
    run: () => void;
    remaining: number;
    started: number;
    timer?: NodeJS.Timeout;
  }>();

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
    const deadline = {
      run,
      remaining: this.timeout,
      started: Date.now(),
      timer: undefined as NodeJS.Timeout | undefined,
    };

    const cancel = () => {
      clearTimeout(deadline.timer);
      this.deadlines.delete(deadline);
    };

    const fire = () => {
      cancel();
      run();
    };

    deadline.run = fire;
    this.deadlines.add(deadline);
    if (!this.paused) {
      deadline.timer = setTimeout(fire, deadline.remaining);
    }

    return cancel;
  };

  setPaused(paused: boolean) {
    if (this.paused === paused || this.disposed) {
      return;
    }

    this.paused = paused;
    for (const deadline of this.deadlines) {
      if (paused) {
        clearTimeout(deadline.timer);
        deadline.remaining = Math.max(0, deadline.remaining - (Date.now() - deadline.started));
      } else {
        deadline.started = Date.now();
        deadline.timer = setTimeout(deadline.run, deadline.remaining);
      }
    }

    if (paused) {
      this.stdout?.pause();
    } else {
      this.stdout?.resume();
      for (const resume of this.resumed) {
        resume();
      }

      this.resumed.clear();
    }
  }

  waitReadable() {
    if (!this.paused || this.disposed) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => this.resumed.add(resolve));
  }

  constructor(
    private options: TerminalSource,
    private events: ControlEvents,
    private timeout: number,
  ) {
    this.captured = options.type === "create";
  }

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

    // A later line in the same read can close Control before the last command resumes.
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
    let shell: string[] = [];

    if (o.type === "create") {
      if (o.command === undefined) {
        shell = [o.shell, "-l"];
      } else {
        shell = [o.shell, "-lc", o.command];
      }
    }

    let pane: string[];

    if (process.platform === "win32") {
      pane = paneCommand(o.socket);
    } else if (process.platform === "linux") {
      pane = [
        "/bin/sh",
        "-c",
        `{ echo ${linuxPaneOomScoreAdjustment} > /proc/self/oom_score_adj; } 2>/dev/null; exec "$@"`,
        "kiteline-pane",
        ...shell,
      ];
    } else {
      pane = shell;
    }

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
          ...pane.map((value) => value.replace(/;$/, "\\;")),
        ]
      : ["attach-session", "-f", "flow-control", "-E", "-t", tmuxSession];

    if (!creating) {
      this.identity = o;
    }

    let stdout;
    let stderr;

    if (process.platform === "win32") {
      const args = ["-N", "-S", msysPath(o.socket), "-f", msysPath(config), "-u", "-C", ...command];

      this.job = await spawnJob(
        join(msysDirectory, "usr/bin/script.exe"),
        [
          "-qef",
          "-E",
          "never",
          "-c",
          "/usr/bin/stty raw -echo && exec " + shellWords([msysPath(tmuxBinary), ...args]),
          "/dev/null",
        ],
        { cwd: creating ? o.workspacePath : undefined, env: tmuxEnvironment() },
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

    await this.command(`refresh-client -B 'life:%*:${this.lifeFormat}'`, (): void => {
      this.startup = "subscribed";
    });

    await this.command(this.paneLifeCommand(this.identity.paneId), (lines: string[]): void => {
      this.startup = "query-replied";
      this.reportPaneExit(readPaneLife(this.options.socket, lines[0] ?? ""));
    });
  }

  async capture(): Promise<void> {
    if (this.disposed) {
      throw new AppError("recording_unavailable", "Recording interrupted");
    }

    const pane = this.identity!.paneId;
    let fields: number[] = [];

    const state = this.expect((format) => {
      const values = format[0]?.split(" ").map(Number);

      if (!values || values.length !== 7 || values.some((value) => !Number.isSafeInteger(value))) {
        throw new AppError("io_error", "Could not read the existing terminal screen");
      }

      fields = values;
    });

    const screen = this.expect((lines) => {
      const [cols, rows, alternate, cursorX, cursorY, cursorVisible, applicationCursor] = fields;
      const resetTerminal = "\x1bc";
      const restoreBuffer = alternate ? "\x1b[?1049h" : "";
      const disableWrapping = "\x1b[?7l";

      // Position each row directly, including the last row, so recovery cannot scroll it away.
      const restoreRows = lines
        .slice(0, rows)
        .map((line, index) => `\x1b[${index + 1};1H${line}\x1b[0m`)
        .join("");

      const enableWrapping = "\x1b[?7h";
      const restoreCursor = `\x1b[${cursorY! + 1};${cursorX! + 1}H`;
      const restoreCursorVisibility = `\x1b[?25${cursorVisible ? "h" : "l"}`;
      const restoreCursorKeys = `\x1b[?1${applicationCursor ? "h" : "l"}`;

      // Restore before readLines delivers notifications following this reply in the same chunk.
      this.events.restore({
        cols: cols!,
        rows: rows!,
        data:
          resetTerminal +
          restoreBuffer +
          disableWrapping +
          restoreRows +
          enableWrapping +
          restoreCursor +
          restoreCursorVisibility +
          restoreCursorKeys,
      });

      this.captured = true;
    });

    const completed = Promise.all([state, screen]);

    this.stdin!.write(
      `display-message -p -t ${pane} '#{pane_width} #{pane_height} #{alternate_on} #{cursor_x} #{cursor_y} #{cursor_flag} #{keypad_cursor_flag}' ; ` +
        `capture-pane -p -e -t ${pane}\n`,
    );

    await completed;
  }

  private expect(consumeReply?: (lines: string[]) => void): Promise<string[]> {
    return new Promise<string[]>((resolve, reject) => {
      const cancel = this.schedule(() =>
        this.fail(new AppError("timeout", "tmux control command timed out")),
      );

      this.pending.push({
        resolve,
        reject,
        cancel,
        consumeReply,
      });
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

  async resize(cols: number, rows: number, signal?: AbortSignal) {
    if (!this.identity) {
      throw new AppError("busy", "Terminal is still being created");
    }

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
    if (this.startup !== "ready" || !this.captured || this.disposed) {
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

        if (error && (this.startup !== "ready" || block.pending.consumeReply)) {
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
        if (block.bytes > limits.controlMessageBytes) {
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

      if (this.captured) {
        this.events.output(data);
      }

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

      if (this.captured) {
        this.events.resize(Number(layout.cols), Number(layout.rows));
      }

      return;
    }

    if (text.startsWith("%subscription-changed life ")) {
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
    for (const resume of this.resumed) {
      resume();
    }

    this.resumed.clear();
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
