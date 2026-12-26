import {
  AppError,
  asError,
  limits,
  type KitelineError,
  type TerminalNotice,
  type ReportIdentity,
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
import { prepareReplay } from "./capture.js";
import { Model } from "./model.js";
import { Attachment } from "./attachment.js";
import { InputQueue, isMissingInputBuffer, webInputBuffer } from "./input.js";
import { RecorderShutdown } from "./shutdown.js";

type History = "retained" | "screen";

interface Display {
  attachment: Attachment;
  history: History;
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
  private readonly redraws = new Map<History, { targets: Set<Attachment>; done: Promise<void> }>();
  private ended = false;
  private failed = false;
  private starting?: Promise<TerminalIdentity>;
  private naturalEnd?: Promise<void>;
  private exitCheck?: Promise<Error | undefined>;
  private explicitSnapshot?: TerminalEndedResult;
  private closing?: Promise<void>;
  constructor(
    readonly options: TerminalSource,
    readonly config: RecorderConfig,
    private emit: (message: RecorderMessage, owner?: string) => boolean,
    private release: () => void,
    private readonly shutdown: RecorderShutdown = new RecorderShutdown(),
  ) {
    this.control = new Control(
      options,
      {
        output: (data) => this.model.output(data),
        resize: (cols, rows) => this.model.resize(cols, rows),
        report: (code, body) => this.model.report(code, body),
        dead: (exitCode: number | null): void => {
          this.queueNaturalEnd(exitCode);
        },
        fault: (error: Error): void => this.reportControlFailure(error),
      },
      limits.interactionTimeout,
    );

    this.model = new Model(
      options,
      {
        notice: (notice, identity) => this.notice(notice, identity),
        programStatus: (summary, status) => {
          if (!this.failed) {
            this.emit({ type: "program.status", sessionId: options.sessionId, summary, status });
          }
        },
      },
      this.control,
    );

    this.input = new InputQueue(
      this.control,
      this.model,
      config,
      shutdown,
      (id: string, frame: TerminalFrame): void => {
        this.frame(id, frame);
      },
      (requestId: string): void => {
        this.emit({ type: "inputReady", sessionId: options.sessionId, requestId });
      },
    );
  }

  private redraw(
    attachment: Attachment,
    history: History,
    finalDeadline?: AbortSignal,
  ): Promise<void> {
    const pending = this.redraws.get(history);

    if (pending) {
      pending.targets.add(attachment);

      return pending.done;
    }

    const targets: Set<Attachment> = new Set([attachment]);
    const done: Promise<void> = this.captureAndPublish(targets, history, finalDeadline);

    this.redraws.set(history, { targets, done });

    return done;
  }

  private async captureAndPublish(
    targets: Set<Attachment>,
    history: History,
    finalDeadline?: AbortSignal,
  ): Promise<void> {
    const historyLines: number = this.options.historyLines;

    try {
      const { lines, publish } = await this.model.captureForDisplay(
        history,
        (lines) => {
          // Share a tmux layout across displays requesting the same history. Reserve its position
          // in each output stream before compression can yield to later events.
          this.redraws.delete(history);
          const publish = Array.from(targets, (target) => target.queueRedraw(historyLines));

          return { lines, publish };
        },
        finalDeadline,
      );

      const snapshot = await prepareReplay(lines, historyLines);

      for (const complete of publish) {
        complete(snapshot);
      }
    } catch (reason) {
      if (this.redraws.get(history)?.targets === targets) {
        this.redraws.delete(history);
      }

      const error = reason instanceof Error ? reason : new Error(String(reason));

      for (const target of targets) {
        target.fail(error);
      }
    }
  }

  private async captureSkippedOutput(finalDeadline?: AbortSignal): Promise<void> {
    const captures: Promise<void>[] = [];

    for (const { attachment, history } of this.displays.values()) {
      if (attachment.needsRedraw) {
        captures.push(this.redraw(attachment, history, finalDeadline));
      }
    }

    await Promise.all(captures);
  }

  start(): Promise<TerminalIdentity> {
    return (this.starting ??= this.initialize().catch(async (error: unknown): Promise<never> => {
      this.reportControlFailure(error);
      // Preserve a pending program exit even if the control connection fails during startup.
      await (this.naturalEnd ?? this.exitCheck);
      throw error;
    }));
  }

  private notice(notice: TerminalNotice, identity: ReportIdentity): void {
    if (this.ended || this.failed) {
      return;
    }

    try {
      if (
        !this.emit(
          {
            type: "notice",
            noticeId: identity.reportId,
            reportedAt: identity.receivedAt,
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

    if (this.options.type === "recover" && !this.naturalEnd) {
      await this.control.command(`delete-buffer -b ${webInputBuffer}`).catch((error: unknown) => {
        if (!isMissingInputBuffer(error)) {
          throw error;
        }
      });

      this.model.publishProgramStatus();
    }

    await this.naturalEnd;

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

  async attach(id: string, history: History): Promise<void> {
    if (this.ended || this.failed) {
      throw new AppError("recording_unavailable", "Terminal recording is unavailable");
    }

    if (this.displays.has(id)) {
      throw new AppError("conflict", "Display is already attached");
    }

    const abort = new AbortController();

    const attachment: Attachment = new Attachment(id, {
      send: (piece) =>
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
      onClose: () => {
        this.displays.delete(id);
        abort.abort(new AppError("cancelled", "Display closed"));
        this.input.detach(id);
        this.maybeRelease();
      },
      requestRedraw: () => void this.redraw(attachment, history),
    });

    this.displays.set(id, { attachment, history, ready: false });
    try {
      await this.model.attach(
        history,
        (snapshot) => attachment.start(snapshot, this.options.historyLines),
        (event) => {
          if (this.explicitSnapshot) {
            return;
          }

          attachment.output(event);
          if (event.type === "resize" && !attachment.needsRedraw && !abort.signal.aborted) {
            void this.redraw(attachment, history);
          }
        },
        abort.signal,
      );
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

  detach(id: string) {
    this.displays.get(id)?.attachment.close();
  }

  consumed(id: string, bytes: number) {
    this.displays.get(id)?.attachment.acknowledge(bytes);
  }

  acceptsInput(id: string) {
    return !this.ended && !this.failed && this.displays.get(id)?.ready;
  }

  private async finish(
    result: Pick<TerminalEndedResult, "exitCode" | "explicit" | "snapshotError">,
  ): Promise<void> {
    if (this.ended || this.failed) {
      return;
    }

    // Expire active records in the final screen. The agent keeps the last live report for history.
    this.model.programStatus.finish("exit");
    this.ended = true;
    void this.input.close();

    const finalDeadline: AbortSignal | undefined = result.explicit
      ? undefined
      : AbortSignal.timeout(limits.interactionTimeout);

    const ended: TerminalEndedResult = this.explicitSnapshot
      ? { ...this.explicitSnapshot, ...result }
      : await this.model.endResult(result, finalDeadline);

    if (!this.explicitSnapshot) {
      await this.captureSkippedOutput(finalDeadline);
    }

    this.control.dispose();

    for (const display of this.displays.values()) {
      display.attachment.end(result.exitCode);
    }

    this.emit(
      { type: "ended", sessionId: this.options.sessionId, result: ended },
      `ended:${this.options.sessionId}`,
    );

    await this.model.dispose();
    this.maybeRelease();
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
      await this.naturalEnd;

      return { reason: "ended" };
    }

    try {
      return await read();
    } catch (error) {
      if (this.ended) {
        await this.naturalEnd;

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

    this.exitCheck = this.releaseControl({ deadline, queryPaneId: paneId, action: reason.type });

    return this.exitCheck;
  }

  private async releaseControl({
    deadline,
    queryPaneId,
    action,
  }: {
    deadline: AbortSignal;
    action?: "end" | "shutdown";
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
          if (action === "end" && !this.naturalEnd) {
            this.explicitSnapshot = await this.model.endResult({
              explicit: true,
              exitCode: null,
            });

            await this.captureSkippedOutput();
          }
        } else {
          this.queueNaturalEnd(pane.exitCode);
        }
      }
    } catch (error) {
      checkError = error instanceof Error ? error : new Error(String(error));
    } finally {
      await this.naturalEnd;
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

      await this.finish(snapshotError ? { ...result, snapshotError } : result);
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
