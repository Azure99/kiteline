import type { IBufferLine } from "@xterm/headless";
import type {
  ScreenOptions,
  ScreenLine,
  TerminalScreen,
  ScreenWait,
  ScreenWaitResult,
  SnapshotResult,
  ScreenWaitDecision,
  TerminalPosition,
  CellStyle,
  TerminalNotice,
  ReportIdentity,
  ProgramReport,
  ProgramStatusSummary,
  ProgramStatusRecord,
  ObservedProgramStatusRecord,
  TerminalEndedResult,
  TerminalActivity,
} from "@kiteline/shared/protocol";
import headless from "@xterm/headless";
import {
  AppError,
  asError,
  terminalEndedResultBytes,
  limits,
  ProgramStatusStore,
  parseProgramStatus,
  newReportIdentity,
  programStatusApp,
} from "@kiteline/shared/protocol";
import { terminalOptions, initializeTerminalUnicode } from "@kiteline/shared/terminal";
import type { TerminalEvent } from "@kiteline/shared/protocol/ipc";
import { decodeSnapshot, parseTerminalActivity, prepareReplay, type Snapshot } from "./capture.js";
import type { Control } from "./control.js";
import { limitTerminalNotice, terminalNotice } from "./notice.js";

const { Terminal } = headless;

interface ModelOptions {
  cols: number;
  rows: number;
  historyLines: number;
}

interface ModelEvents {
  notice?: (notice: TerminalNotice, identity: ReportIdentity) => void;
  programStatus?: (summary: ProgramStatusSummary, status?: ProgramReport) => void;
}

interface Observation {
  captured: Snapshot;
  position: TerminalPosition;
  history: number;
  programStatus: ProgramStatusRecord[];
  decision?: ScreenWaitDecision;
}

type EndMetadata = Omit<TerminalEndedResult, "snapshot">;

export class Model {
  cols: number;
  rows: number;
  readonly programStatus = new ProgramStatusStore();
  private get epoch(): string {
    return this.control.epoch;
  }

  private seq = 0;
  private programEvents: ObservedProgramStatusRecord[] = [];
  private discardedProgramEventSeq = 0;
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
      this.publishProgramStatus();

      return;
    }

    if (code === 9 || code === 777) {
      const report = terminalNotice(code, body.replaceAll("\uFEFF", ""));

      if (report) {
        this.events.notice?.(report, newReportIdentity());
      }
    } else if (code === 133 && (body === "A" || body.startsWith("A;"))) {
      this.programStatus.finish("prompt");
      this.publishProgramStatus();
    } else if (code === 7501) {
      const report = parseProgramStatus(body);

      if (!report) {
        return;
      }

      const appeared = this.programStatus.apply(report, this.seq);

      if (appeared) {
        this.programEvents.push({ ...appeared, appearanceSeq: this.seq });
        if (this.programEvents.length > limits.terminalStateHistoryAppearances) {
          this.discardedProgramEventSeq = this.programEvents.shift()!.appearanceSeq;
        }
      }

      this.publishProgramStatus();
      if (appeared) {
        for (const listener of this.statusListeners) {
          listener();
        }
      }

      if (
        appeared &&
        (appeared.state === "blocked" ||
          (appeared.id === "" && (appeared.state === "done" || appeared.state === "error")))
      ) {
        this.events.notice?.(
          limitTerminalNotice({
            title: appeared.title ?? "",
            body: appeared.msg ?? "",
            state: appeared.state,
            programId: appeared.id,
            app: programStatusApp(appeared, this.programStatus.snapshot()),
          }),
          appeared,
        );
      }
    }
  }

  output(data: Buffer): void {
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

  publishProgramStatus(): void {
    this.events.programStatus?.(this.programStatus.summary(), this.programStatus.currentReport());
  }

  captureForDisplay<T>(
    history: "retained" | "screen",
    read: (lines: string[]) => T,
    finalDeadline?: AbortSignal,
  ): Promise<T> {
    return this.control.capture(
      history === "retained" ? this.options.historyLines : 0,
      read,
      finalDeadline,
    );
  }

  async attach(
    history: "retained" | "screen",
    begin: (snapshot: Snapshot) => void,
    live: (event: TerminalEvent) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const block = await this.captureForDisplay(history, (lines) => {
      signal.throwIfAborted();
      this.listeners.add(live);
      signal.addEventListener("abort", () => this.listeners.delete(live), { once: true });

      return lines;
    });

    const snapshot = await prepareReplay(block, this.options.historyLines);

    signal.throwIfAborted();
    begin(snapshot);
  }

  private captureObservation(
    { tail }: ScreenOptions,
    {
      decide,
      finalDeadline,
    }: { decide?: () => ScreenWaitDecision | undefined; finalDeadline?: AbortSignal } = {},
  ): Promise<Observation> {
    const history = Math.min(tail ?? 0, this.options.historyLines);

    return this.control.capture(
      history,
      (lines) => ({
        decision: decide?.(),
        captured: decodeSnapshot(lines, this.options.historyLines, { scrollback: history }),
        position: this.position(),
        history,
        programStatus: this.programStatus.snapshot(),
      }),
      finalDeadline,
    );
  }

  private async renderScreen(
    observation: Observation,
    options: ScreenOptions,
    ended?: EndMetadata,
  ): Promise<TerminalScreen> {
    const { captured, history } = observation;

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

      return this.screen(terminal, observation, options, ended);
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

  private screen(
    terminal: InstanceType<typeof Terminal>,
    { position, captured, programStatus }: Observation,
    options: ScreenOptions,
    ended?: EndMetadata,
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
      input: { epoch: position.epoch, inputSeq: captured.inputSeq },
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
    const ended: EndMetadata = {
      reason: "ended",
      exitCode,
      explicit,
    };

    if (snapshotError) {
      ended.snapshotError = snapshotError;
    }

    try {
      const observation = await this.captureObservation({}, { finalDeadline });

      Object.assign(ended, observation.captured.activity);
      const snapshot = await this.renderScreen(observation, { attrs: true }, ended);

      return { ...ended, snapshot };
    } catch (error) {
      return { ...ended, snapshotError: snapshotError ?? asError(error) };
    }
  }

  activity(): Promise<TerminalActivity> {
    return this.control.capture("activity", (lines: string[]) => {
      const [activity] = lines;

      if (!activity?.startsWith("activity ")) {
        throw new AppError("io_error", "Missing tmux activity times");
      }

      return parseTerminalActivity(activity.slice("activity ".length));
    });
  }

  async observe(options: ScreenOptions): Promise<Exclude<SnapshotResult, TerminalEndedResult>> {
    const observation = await this.captureObservation(options);
    const snapshot = await this.renderScreen(observation, options);

    return { ...snapshot, reason: "full" };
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

      const decision = (): ScreenWaitDecision | undefined => {
        const position = this.position();

        if (options.mode === "state") {
          const matches = (record: ProgramStatusRecord) =>
            record.id === "" && options.states.includes(record.state);

          if (!stateAfter) {
            matched = this.programStatus.find(matches);
            stateAfter = position;
          } else {
            if (position.epoch !== stateAfter.epoch) {
              return { reason: "reset" };
            }

            const after = stateAfter;

            matched =
              this.programEvents.findLast(
                (event) => event.appearanceSeq > after.seq && matches(event),
              ) ?? matched;

            if (!matched && after.seq < this.discardedProgramEventSeq) {
              return {
                reason: "gap",
                retainedAfter: { epoch: position.epoch, seq: this.discardedProgramEventSeq },
              };
            }

            // A control block may deliver multiple reports after the same
            // output. Keep the current position open until its last report.
            if (position.seq > after.seq) {
              stateAfter = { epoch: position.epoch, seq: position.seq - 1 };
            }
          }

          if (matched) {
            return { reason: "matched", record: matched };
          }
        }

        if (options.mode === "change") {
          if (position.epoch !== options.after.epoch) {
            return { reason: "reset" };
          }

          if (position.seq > options.after.seq) {
            return { reason: "changed" };
          }
        }

        if (options.mode === "quiet" && quietAt <= deadline && Date.now() >= quietAt) {
          return { reason: "quiet" };
        }

        if (Date.now() >= deadline) {
          return { reason: "timeout" };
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

        void resolveAtBoundary().catch((error: unknown) => {
          cleanup();
          reject(error);
        });
      };

      const resolveAtBoundary = async (): Promise<void> => {
        // Output already queued in tmux can change the decision, especially
        // quiet or the latest matching state, before the capture boundary.
        const observation = await this.captureObservation(options, {
          decide: () => {
            const result = decision();

            if (result) {
              cleanup();
            }

            return result;
          },
        });

        if (!observation.decision) {
          capturing = false;
          if (!this.stopped) {
            check();
          }

          return;
        }

        const snapshot = await this.renderScreen(observation, options);

        resolve({ ...observation.decision, snapshot });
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
