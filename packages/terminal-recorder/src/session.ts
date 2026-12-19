import {
  AppError,
  asError,
  limits,
  type KitelineError,
  type TerminalNotice,
  type TerminalEndedResult,
} from "@kiteline/shared/protocol";
import type {
  TerminalSource,
  TerminalIdentity,
  RecorderConfig,
  RecorderMessage,
  TerminalFrame,
} from "@kiteline/shared/protocol/ipc";
import { killTerminalServer, type PaneLife } from "@kiteline/shared/terminal/node";
import { Control } from "./control.js";
import { Model, modelLimits } from "./model.js";
import { Attachment } from "./attachment.js";
import { InputQueue, isMissingInputBuffer, webInputBuffer } from "./input.js";
import { RecorderShutdown } from "./shutdown.js";

interface Display {
  attachment: Attachment;
  abort: AbortController;
  unsubscribe?: () => void;
  ready: boolean;
}

export type SessionCloseReason =
  | { type: "retire" }
  | { type: "shutdown"; controlDeadline: AbortSignal };

export class RecordedSession {
  readonly model: Model;
  readonly control: Control;
  readonly input: InputQueue;
  readonly displays = new Map<string, Display>();
  private ended = false;
  private failed = false;
  private starting?: Promise<TerminalIdentity>;
  private naturalEnd?: Promise<void>;
  private exitCheck?: Promise<Error | undefined>;
  private closing?: Promise<void>;
  private initialized: boolean;
  constructor(
    readonly options: TerminalSource,
    readonly config: RecorderConfig,
    private emit: (message: RecorderMessage, owner?: string) => boolean,
    private release: () => void,
    private readonly shutdown: RecorderShutdown = new RecorderShutdown(),
  ) {
    this.initialized = options.type === "create";

    this.model = new Model(
      { cols: options.cols, rows: options.rows, historyLines: options.historyLines },
      {
        fault: (error) => this.fault(error),
        backlogChanged: () => this.pressure(),
        notice: (notice) => this.notice(notice),
        programStatus: (summary) => {
          // Current facts use the reliable lane, whose failure closes the recorder.
          if (this.initialized && !this.failed) {
            this.emit({ type: "program.status", sessionId: options.sessionId, summary });
          }
        },
      },
    );

    this.control = new Control(
      options,
      {
        output: (data) => this.model.output(data),
        resize: (cols, rows) => this.model.resize(cols, rows),
        restore: (snapshot) => {
          this.model.resize(snapshot.cols, snapshot.rows);
          this.model.output(Buffer.from(snapshot.data));

          // Keep synthetic restore silent and separate it from the next real output batch.
          void this.model.ordered(() => {
            this.initialized = true;
          });
        },
        dead: (exitCode: number | null): void => {
          this.queueNaturalEnd(exitCode);

          // A subscription can settle a stalled query before the model drains its last output.
          if (this.exitCheck) {
            this.control.dispose();
          }
        },
        fault: (error: Error): void => this.reportControlFailure(error),
      },
      limits.interactionTimeout,
    );

    this.input = new InputQueue(
      this.control,
      this.model,
      config,
      shutdown,
      (id: string, frame: TerminalFrame): void => {
        this.frame(id, frame);
      },
    );
  }

  start(): Promise<TerminalIdentity> {
    return (this.starting ??= this.initialize().catch(async (error: unknown): Promise<never> => {
      this.reportControlFailure(error);
      // A failed redraw must not overtake an exit queued behind the program's last output.
      await (this.naturalEnd ?? this.exitCheck);
      throw error;
    }));
  }

  private notice(notice: TerminalNotice): void {
    if (!this.initialized || this.ended || this.failed) {
      return;
    }

    try {
      if (
        !this.emit(
          {
            type: "notice",
            sessionId: this.options.sessionId,
            notice,
          },
          `notice:${this.options.sessionId}`,
        )
      ) {
        console.error(`Terminal report dropped for ${this.options.sessionId}: IPC unavailable`);
      }
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "limit_exceeded") {
        throw error;
      }

      console.error(`Terminal report dropped for ${this.options.sessionId}: ${error.message}`);
    }
  }

  private async initialize(): Promise<TerminalIdentity> {
    const identity = await this.control.start();

    if (!this.initialized) {
      await this.control.command(`delete-buffer -b ${webInputBuffer}`).catch((error: unknown) => {
        if (!isMissingInputBuffer(error)) {
          throw error;
        }
      });

      await this.control.capture();
      await this.model.checkpointNow();
      if (this.failed || this.ended) {
        throw new AppError("recording_unavailable", "Terminal ended or recording interrupted");
      }

      this.emit({
        type: "program.status",
        sessionId: this.options.sessionId,
        summary: this.model.programStatus.summary(),
      });

      await this.input.redraw();
      await this.model.checkpointNow();
      if (this.failed && !this.ended) {
        throw new AppError("recording_unavailable", "Terminal recording interrupted");
      }
    }

    return identity;
  }

  private frame(id: string, frame: TerminalFrame) {
    if (frame.type === "ready") {
      const display = this.displays.get(id);

      if (display) {
        display.ready = true;
      }
    }

    return this.emit(
      { type: "frame", sessionId: this.options.sessionId, attachmentId: id, frame },
      frame.type === "error" || frame.type === "ended" ? undefined : id,
    );
  }

  async attach(id: string, history: "retained" | "screen", historyGap: boolean) {
    if (this.ended || this.failed) {
      throw new AppError("recording_unavailable", "Terminal recording is unavailable");
    }

    if (this.displays.has(id)) {
      throw new AppError("conflict", "Display is already attached");
    }

    const abort = new AbortController();

    const attachment = new Attachment(
      id,
      (piece) =>
        Buffer.isBuffer(piece)
          ? this.emit(
              {
                type: "bytes",
                sessionId: this.options.sessionId,
                attachmentId: id,
                dataBase64: piece.toString("base64"),
              },
              id,
            )
          : this.frame(id, piece),
      () => {
        const display = this.displays.get(id);

        this.displays.delete(id);
        display?.unsubscribe?.();
        abort.abort(new AppError("cancelled", "Display closed"));
        this.input.detach(id);
        this.maybeRelease();
      },
    );

    const display: Display = { attachment, abort, ready: false };

    this.displays.set(id, display);
    try {
      display.unsubscribe = await this.model.attach(
        history,
        limits.interactionTimeout,
        (snapshot) => attachment.start(snapshot, this.options.historyLines, historyGap),
        attachment.output,
        abort.signal,
      );

      if (abort.signal.aborted) {
        display.unsubscribe();
      }
    } catch (error) {
      attachment.fail(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }

  private maybeRelease() {
    if (!this.closing && (this.ended || this.failed) && !this.displays.size) {
      this.release();
    }
  }

  private pressure() {
    if (this.ended || this.failed) {
      return;
    }

    const pending = this.model.backlog;

    const threshold = this.control.paused
      ? modelLimits.terminalModelLowWaterBytes
      : modelLimits.terminalModelHighWaterBytes;

    // Leave room for the current stdout chunk, which readLines still finishes after pause().
    this.control.setPaused(pending >= threshold);
  }

  detach(id: string) {
    this.displays.get(id)?.attachment.close();
  }

  consumed(id: string, bytes: number) {
    this.displays.get(id)?.attachment.acknowledge(bytes);
  }

  acceptsInput(id: string) {
    return !this.ended && !this.failed && this.displays.get(id)?.ready;
  }

  private finish({
    exitCode,
    explicit,
    snapshotError,
  }: Pick<TerminalEndedResult, "exitCode" | "explicit" | "snapshotError">): Promise<void> {
    return this.model.ordered(() => {
      if (this.ended || this.failed) {
        return;
      }

      this.model.finishProgramStatus();
      this.ended = true;
      void this.input.close();
      this.control.dispose();
      for (const display of this.displays.values()) {
        display.attachment.end(exitCode);
      }

      this.emit(
        {
          type: "ended",
          sessionId: this.options.sessionId,
          result: this.initialized
            ? this.model.endResult({
                exitCode,
                explicit,
                snapshotError,
                historyGap: this.options.type === "recover",
              })
            : {
                reason: "ended",
                exitCode,
                explicit,
                snapshotError: {
                  code: "recording_unavailable",
                  message: "Terminal ended before its screen could be recovered",
                },
              },
        },
        `ended:${this.options.sessionId}`,
      );

      void this.model.dispose();
      this.maybeRelease();
    });
  }

  private reportControlFailure(cause: unknown): void {
    // A final query reports its own errors. A later disconnect cannot undo a known exit.
    if (!this.exitCheck && !this.naturalEnd) {
      this.fault(cause);
    }
  }

  private fault(cause: unknown): void {
    if (this.ended || this.failed) {
      return;
    }

    const error = cause instanceof Error ? cause : new Error(String(cause));

    this.failed = true;
    void this.input.close();
    this.control.dispose(error);
    const fault = new AppError("recording_unavailable", error.message);

    for (const display of this.displays.values()) {
      display.attachment.fail(fault);
    }

    this.emit({ type: "fault", sessionId: this.options.sessionId, error: asError(fault) });
    void this.model.dispose();
    this.maybeRelease();
  }

  async observe<T>(read: () => Promise<T>): Promise<T | { reason: "ended" }> {
    if (this.ended) {
      return { reason: "ended" };
    }

    try {
      return await read();
    } catch (error) {
      if (this.ended) {
        return { reason: "ended" };
      }

      throw error;
    }
  }

  private checkExitAndCloseControl(
    reason: SessionCloseReason | { type: "end" },
  ): Promise<Error | undefined> {
    if (this.exitCheck) {
      return this.exitCheck;
    }

    const deadline: AbortSignal =
      reason.type === "shutdown" ? reason.controlDeadline : this.shutdown.controlDeadline();

    const paneId: string | undefined = this.control.paneForExitCheck;

    if (reason.type === "retire" || this.naturalEnd || !paneId) {
      return this.releaseControl({ deadline });
    }

    this.exitCheck = this.releaseControl({ deadline, queryPaneId: paneId });

    return this.exitCheck;
  }

  private async releaseControl({
    deadline,
    queryPaneId,
  }: {
    deadline: AbortSignal;
    queryPaneId?: string;
  }): Promise<Error | undefined> {
    const interrupt = (): void => {
      this.control.forceClose(
        new AppError("timeout", "tmux exit check timed out while closing the recording"),
      );
    };

    if (deadline.aborted) {
      interrupt();
    } else {
      deadline.addEventListener("abort", interrupt);
    }

    let checkError: Error | undefined;

    try {
      if (queryPaneId) {
        this.control.signal.throwIfAborted();
        const pane: PaneLife | undefined = await this.control.queryPaneLife(queryPaneId);

        if (!pane) {
          throw new AppError("io_error", "Could not read the final terminal state from tmux");
        }

        // The query reply and a disconnect can arrive in one read, in that order.
        if (pane.alive) {
          this.control.signal.throwIfAborted();
        } else {
          this.queueNaturalEnd(pane.exitCode);
        }
      }
    } catch (error) {
      checkError = error instanceof Error ? error : new Error(String(error));
    } finally {
      await this.control.close();
      deadline.removeEventListener("abort", interrupt);
    }

    if (this.naturalEnd) {
      await this.naturalEnd;

      return;
    }

    return checkError;
  }

  private queueNaturalEnd(exitCode: number | null): void {
    this.naturalEnd ??= this.finish({ exitCode, explicit: false });
  }

  async end(): Promise<void> {
    await this.starting?.catch(() => {});
    const checkError: Error | undefined = await this.checkExitAndCloseControl({ type: "end" });

    try {
      const result: Pick<TerminalEndedResult, "exitCode" | "explicit"> = await killTerminalServer(
        this.options.socket,
        this.shutdown.commandDeadline(),
      );

      if (this.ended) {
        return;
      }

      const snapshotError: KitelineError | undefined = checkError
        ? {
            code: "recording_unavailable",
            message: `Final screen may be incomplete: ${checkError.message}`,
          }
        : undefined;

      await this.finish({ ...result, snapshotError });
    } catch (error) {
      this.fault(error);
      throw error;
    }
  }

  close(reason: SessionCloseReason = { type: "retire" }): Promise<void> {
    if (this.closing) {
      return this.closing;
    }

    this.closing = (async (): Promise<void> => {
      const input: Promise<void> = this.input.close();
      const checkError: Error | undefined = await this.checkExitAndCloseControl(reason);

      if (checkError) {
        this.fault(checkError);
      }

      this.failed = true;
      await this.starting?.catch(() => {});

      for (const display of this.displays.values()) {
        display.attachment.close();
      }

      await Promise.all([input, this.model.dispose()]);
    })();

    return this.closing;
  }
}
