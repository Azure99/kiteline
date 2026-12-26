import { randomUUID } from "node:crypto";
import type { IBufferLine } from "@xterm/headless";
import type {
  ScreenOptions,
  ScreenLine,
  TerminalScreen,
  ScreenWait,
  ScreenWaitResult,
  SnapshotResult,
  InputPosition,
  CellStyle,
  TerminalNotice,
  ProgramStatusSummary,
  ProgramStatusRecord,
  ObservedProgramStatusRecord,
  TerminalEndedResult,
} from "@kiteline/shared/protocol";
import headless from "@xterm/headless";
import {
  AppError,
  asError,
  terminalEndedResultBytes,
  limits,
  ProgramStatusStore,
  parseProgramStatus,
} from "@kiteline/shared/protocol";
import { terminalOptions, initializeTerminalUnicode } from "@kiteline/shared/terminal";
import type { TerminalEvent } from "@kiteline/shared/protocol/ipc";
import { decodeSnapshot, prepareReplay, type Snapshot } from "./capture.js";
import type { Control } from "./control.js";
import { limitTerminalNotice, terminalNotice } from "./notice.js";

const { Terminal } = headless;

export function eventCost(event: TerminalEvent) {
  return event.type === "output" ? event.data.length : 32;
}

interface ModelOptions {
  cols: number;
  rows: number;
  historyLines: number;
}

interface ModelEvents {
  notice?: (notice: TerminalNotice) => void;
  programStatus?: (summary: ProgramStatusSummary) => void;
}

export class Model {
  cols: number;
  rows: number;
  readonly programStatus = new ProgramStatusStore();
  private epoch = randomUUID();
  private seq = 0;
  private programEvents: ObservedProgramStatusRecord[] = [];
  private discardedProgramEventSeq = 0;
  private inputSeq = 0;
  private observers = new AbortController();
  private statusListeners = new Set<() => void>();
  private listeners = new Set<(event: TerminalEvent) => void>();
  private get stopped() {
    return this.observers.signal.aborted;
  }

  constructor(
    private options: ModelOptions,
    private events: ModelEvents,
    private control: Control,
  ) {
    this.cols = options.cols;
    this.rows = options.rows;
  }

  report(code: number, body: string): void {
    if (code === 0) {
      this.programStatus.reset();
      this.events.programStatus?.(this.programStatus.summary());

      return;
    }

    if (code === 9 || code === 777) {
      const report = terminalNotice(code, body.replaceAll("\uFEFF", ""));

      if (report) {
        this.events.notice?.(report);
      }
    } else if (code === 133 && (body === "A" || body.startsWith("A;"))) {
      this.finishProgramStatus();
    } else if (code === 7501) {
      const report = parseProgramStatus(body);

      if (!report) {
        return;
      }

      const appeared = this.programStatus.apply(report, this.seq);

      if (appeared && report.state !== "clear") {
        this.programEvents.push({ ...report, appearanceSeq: this.seq });
        if (this.programEvents.length > limits.terminalStateHistoryAppearances) {
          this.discardedProgramEventSeq = this.programEvents.shift()!.appearanceSeq;
        }
      }

      this.events.programStatus?.(this.programStatus.summary());
      if (appeared) {
        for (const listener of this.statusListeners) {
          listener();
        }
      }

      if (
        appeared &&
        (report.state === "blocked" ||
          (report.id === "" && (report.state === "done" || report.state === "error")))
      ) {
        this.events.notice?.(
          limitTerminalNotice({
            title: report.title ?? "",
            body: report.msg ?? "",
            state: report.state,
          }),
        );
      }
    }
  }

  output(data: Buffer) {
    if (this.stopped || !data.length) {
      return;
    }

    this.record({ type: "output", data });
  }

  resize(cols: number, rows: number) {
    if (this.stopped || (this.cols === cols && this.rows === rows)) {
      return;
    }

    this.cols = cols;
    this.rows = rows;
    this.record({ type: "resize", cols, rows });
  }

  waitForSize(
    cols: number,
    rows: number,
    schedule: (fail: () => void) => () => void,
    signal: AbortSignal,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        cancel();
        this.listeners.delete(check);
        signal.removeEventListener("abort", abort);
      };

      const check = () => {
        if (this.cols === cols && this.rows === rows) {
          cleanup();
          resolve();
        }
      };

      const cancel = schedule(() => {
        cleanup();
        reject(new AppError("timeout", "Actual terminal dimensions were not received"));
      });

      const abort = () => {
        cleanup();
        reject(signal.reason);
      };

      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) {
        abort();

        return;
      }

      this.listeners.add(check);
      check();
    });
  }

  private record(event: TerminalEvent) {
    this.seq++;
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  finishProgramStatus() {
    this.programStatus.promptOrExit();
    this.events.programStatus?.(this.programStatus.summary());
  }

  async attach(
    history: "retained" | "screen",
    begin: (snapshot: Snapshot) => void,
    live: (event: TerminalEvent) => void,
    signal: AbortSignal,
  ) {
    const historyLines = history === "retained" ? this.options.historyLines : 0;

    let block!: string[];

    await this.control.capture(historyLines, (lines) => {
      signal.throwIfAborted();
      block = lines;
      this.listeners.add(live);
    });

    const unsubscribe = () => this.listeners.delete(live);

    try {
      const snapshot = await prepareReplay(block, this.options.historyLines);

      signal.throwIfAborted();
      begin(snapshot);

      return unsubscribe;
    } catch (error) {
      unsubscribe();
      throw error;
    }
  }

  private async projected<T>(
    tail: number | undefined,
    read: (
      terminal: InstanceType<typeof Terminal>,
      at: { epoch: string; seq: number },
      input: InputPosition,
      capture: Snapshot,
      status: ProgramStatusRecord[],
    ) => T,
    { atBoundary, finalDeadline }: { atBoundary?: () => void; finalDeadline?: AbortSignal } = {},
  ): Promise<T> {
    const history = Math.min(tail ?? 0, this.options.historyLines);
    let captured!: Snapshot;
    let position!: { epoch: string; seq: number };
    let input!: InputPosition;
    let status!: ProgramStatusRecord[];

    await this.control.capture(
      history,
      (lines) => {
        atBoundary?.();
        captured = decodeSnapshot(lines, this.options.historyLines, { scrollback: history });
        position = this.position();
        input = this.inputState();
        status = this.programStatus.snapshot();
      },
      finalDeadline,
    );

    const terminal = new Terminal({
      ...terminalOptions(history),
      cols: captured.cols,
      rows: captured.rows,
    });

    try {
      initializeTerminalUnicode(terminal);
      await new Promise<void>((resolve) => terminal.write(captured.data, resolve));
      if (terminal.buffer.normal.baseY < Math.min(history, captured.historySize)) {
        throw new AppError("limit_exceeded", "Terminal observation exceeds the size limit");
      }

      return read(terminal, position, input, captured, status);
    } finally {
      terminal.dispose();
    }
  }

  position() {
    if (this.stopped) {
      throw new AppError("recording_unavailable", "Recording interrupted");
    }

    return { epoch: this.epoch, seq: this.seq };
  }

  admitInput(condition?: InputPosition) {
    if (condition && (condition.epoch !== this.epoch || condition.inputSeq !== this.inputSeq)) {
      throw new AppError("conflict", "Terminal input position has changed");
    }

    this.inputSeq++;
  }

  inputState(): InputPosition {
    return {
      epoch: this.epoch,
      inputSeq: this.inputSeq,
    };
  }

  private screen(
    terminal: InstanceType<typeof Terminal>,
    position: { epoch: string; seq: number },
    input: InputPosition,
    captured: Snapshot,
    programStatus: ProgramStatusRecord[],
    options: ScreenOptions,
    ended?: Pick<TerminalEndedResult, "reason" | "exitCode" | "explicit" | "snapshotError">,
  ): TerminalScreen {
    const active = terminal.buffer.active;
    let lineBytes = 0;

    const project = (line: IBufferLine): ScreenLine => {
      const result: ScreenLine = {
        text: line.translateToString(true, 0, terminal.cols),
        wrapped: line.isWrapped,
      };

      if (options.attrs) {
        const runs: NonNullable<ScreenLine["attrs"]> = [];
        let cell = active.getNullCell();
        let previous = active.getNullCell();

        for (let x = 0; x < terminal.cols; x++) {
          line.getCell(x, cell);
          const last = runs.at(-1);

          if (last?.end === x && cell.attributesEquals(previous)) {
            last.end++;
          } else if (!cell.isAttributeDefault()) {
            const style: CellStyle = {};

            if (cell.isFgPalette()) {
              style.fg = { palette: cell.getFgColor() };
            } else if (cell.isFgRGB()) {
              style.fg = { rgb: `#${cell.getFgColor().toString(16).padStart(6, "0")}` };
            }

            if (cell.isBgPalette()) {
              style.bg = { palette: cell.getBgColor() };
            } else if (cell.isBgRGB()) {
              style.bg = { rgb: `#${cell.getBgColor().toString(16).padStart(6, "0")}` };
            }

            if (cell.isBold()) {
              style.bold = true;
            }

            if (cell.isDim()) {
              style.dim = true;
            }

            if (cell.isItalic()) {
              style.italic = true;
            }

            if (cell.isUnderline()) {
              style.underline = true;
            }

            if (cell.isInverse()) {
              style.inverse = true;
            }

            if (cell.isInvisible()) {
              style.invisible = true;
            }

            if (cell.isBlink()) {
              style.blink = true;
            }

            if (cell.isStrikethrough()) {
              style.strikethrough = true;
            }

            if (cell.isOverline()) {
              style.overline = true;
            }

            if (Object.keys(style).length) {
              runs.push({ start: x, end: x + 1, ...style });
            }
          }

          [cell, previous] = [previous, cell];
        }

        result.attrs = runs;
      }

      // Stop building a large tail before allocating a reply that IPC cannot carry.
      // This lower bound excludes the envelope, whose existing writer checks the full size.
      lineBytes += Buffer.byteLength(JSON.stringify(result));
      if (!ended && lineBytes > limits.controlMessageBytes) {
        throw new AppError("limit_exceeded", "Terminal observation exceeds the size limit");
      }

      return result;
    };

    const normal = terminal.buffer.normal;
    const omitted = Math.max(0, captured.historySize - normal.baseY);

    const snapshot: TerminalScreen = {
      position,
      input,
      cols: terminal.cols,
      rows: terminal.rows,
      active: active.type,
      cursor: { x: active.cursorX, y: active.cursorY, visible: terminal.modes.showCursor },
      screen: [],
      synchronizedOutput: captured.synchronizedOutput,
      programStatus,
    };

    if (ended) {
      snapshot.screenOmitted = terminal.rows;
      let bytes = 0;

      for (let y = terminal.rows - 1; y >= 0; y--) {
        const line = project(active.getLine(active.baseY + y)!);
        const added = Buffer.byteLength(JSON.stringify(line)) + (snapshot.screen.length ? 1 : 0);

        const metadataBytes = Buffer.byteLength(
          JSON.stringify({ ...ended, snapshot: { ...snapshot, screen: [], screenOmitted: y } }),
        );

        if (metadataBytes + bytes + added > terminalEndedResultBytes) {
          break;
        }

        snapshot.screen.unshift(line);
        snapshot.screenOmitted = y;
        bytes += added;
      }

      if (Buffer.byteLength(JSON.stringify({ ...ended, snapshot })) > terminalEndedResultBytes) {
        throw new AppError("limit_exceeded", "Terminal end result metadata exceeds the size limit");
      }
    } else {
      snapshot.screen = Array.from({ length: terminal.rows }, (_, y) =>
        project(active.getLine(active.baseY + y)!),
      );

      if (options.tail !== undefined) {
        snapshot.tail = {
          buffer: "normal",
          omitted,
          lines: Array.from({ length: normal.baseY }, (_, y) => project(normal.getLine(y)!)),
        };
      }
    }

    return snapshot;
  }

  async endResult(
    {
      exitCode,
      explicit,
      snapshotError,
    }: Pick<TerminalEndedResult, "exitCode" | "explicit" | "snapshotError">,
    finalDeadline?: AbortSignal,
  ): Promise<TerminalEndedResult> {
    const ended: Pick<TerminalEndedResult, "reason" | "exitCode" | "explicit" | "snapshotError"> = {
      reason: "ended",
      exitCode,
      explicit,
    };

    if (snapshotError) {
      ended.snapshotError = snapshotError;
    }

    try {
      return {
        ...ended,
        snapshot: await this.projected(
          0,
          (terminal, at, input, captured, status) =>
            this.screen(terminal, at, input, captured, status, { attrs: true }, ended),
          { finalDeadline },
        ),
      };
    } catch (error) {
      return { ...ended, snapshotError: snapshotError ?? asError(error) };
    }
  }

  observe(options: ScreenOptions): Promise<Exclude<SnapshotResult, TerminalEndedResult>> {
    return this.projected(options.tail, (terminal, at, input, captured, status) => ({
      ...this.screen(terminal, at, input, captured, status, options),
      reason: "full" as const,
    }));
  }

  wait(
    options: ScreenWait,
    deadline: number,
  ): Promise<Exclude<ScreenWaitResult, TerminalEndedResult>> {
    type WaitingResult = Exclude<ScreenWaitResult, TerminalEndedResult>;

    return new Promise<WaitingResult>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let quietAt = 0;
      let capturing = false;
      let stateAfter = options.mode === "state" ? options.after : undefined;
      let matched: ObservedProgramStatusRecord | undefined;

      const cleanup = () => {
        clearTimeout(timer);
        this.listeners.delete(activity);
        this.statusListeners.delete(check);
        this.observers.signal.removeEventListener("abort", abort);
      };

      const abort = () => {
        cleanup();
        reject(this.observers.signal.reason);
      };

      const decision = (): WaitingResult["reason"] | undefined => {
        const position = this.position();

        if (options.mode === "state") {
          const matches = (record: ProgramStatusRecord) =>
            record.id === "" && options.states.includes(record.state);

          if (!stateAfter) {
            matched = this.programStatus.find(matches);
            stateAfter = position;
          } else {
            if (position.epoch !== stateAfter.epoch) {
              return "reset";
            }

            const after = stateAfter;

            matched =
              this.programEvents.findLast(
                (event) => event.appearanceSeq > after.seq && matches(event),
              ) ?? matched;

            if (!matched && after.seq < this.discardedProgramEventSeq) {
              return "gap";
            }

            // A control block may deliver multiple reports after the same
            // output. Keep the current position open until its last report.
            if (position.seq > after.seq) {
              stateAfter = { epoch: position.epoch, seq: position.seq - 1 };
            }
          }

          if (matched) {
            return "matched";
          }
        }

        if (options.mode === "change") {
          if (position.epoch !== options.after.epoch) {
            return "reset";
          }

          if (position.seq > options.after.seq) {
            return "changed";
          }
        }

        if (options.mode === "quiet" && quietAt <= deadline && Date.now() >= quietAt) {
          return "quiet";
        }

        if (Date.now() >= deadline) {
          return "timeout";
        }
      };

      const check = () => {
        if (capturing) {
          return;
        }

        clearTimeout(timer);
        if (!decision()) {
          const wakeAt = options.mode === "quiet" ? Math.min(deadline, quietAt) : deadline;

          timer = setTimeout(check, Math.max(1, wakeAt - Date.now()));

          return;
        }

        capturing = true;
        let reason: WaitingResult["reason"] | undefined;
        let retainedAfter = 0;

        // Output already queued in tmux can change the decision, especially
        // quiet or the latest matching state, before the capture boundary.
        void this.projected(
          options.tail,
          (terminal, at, input, captured, status) =>
            this.screen(terminal, at, input, captured, status, options),
          {
            atBoundary: () => {
              reason = decision();
              if (reason) {
                retainedAfter = this.discardedProgramEventSeq;
                cleanup();
              }
            },
          },
        ).then(
          (snapshot) => {
            if (!reason) {
              capturing = false;
              if (!this.stopped) {
                check();
              }
            } else if (reason === "matched") {
              resolve({ reason, snapshot, record: matched! });
            } else if (reason === "gap") {
              resolve({
                reason,
                snapshot,
                retainedAfter: { epoch: this.epoch, seq: retainedAfter },
              });
            } else {
              resolve({ reason, snapshot });
            }
          },
          (error: unknown) => {
            cleanup();
            reject(error);
          },
        );
      };

      const activity = () => {
        if (options.mode === "quiet") {
          quietAt = Date.now() + options.quietMs;
        }

        check();
      };

      if (this.stopped) {
        abort();

        return;
      }

      if (options.mode === "state") {
        this.statusListeners.add(check);
      } else {
        this.listeners.add(activity);
      }

      this.observers.signal.addEventListener("abort", abort, { once: true });
      activity();
    });
  }

  async dispose() {
    this.observers.abort(new AppError("recording_unavailable", "Recording interrupted"));
    this.listeners.clear();
  }
}
