import { AppError, asError, limits, type TerminalNotice } from "@kiteline/shared/protocol";
import type {
  TerminalSource,
  TerminalIdentity,
  RecorderConfig,
  RecorderMessage,
  TerminalFrame,
} from "@kiteline/shared/protocol/ipc";
import { tmux } from "@kiteline/shared/terminal/node";
import { Control } from "./control.js";
import { Model, modelLimits } from "./model.js";
import { Attachment } from "./attachment.js";
import { InputQueue, isMissingInputBuffer, webInputBuffer } from "./input.js";

interface Display {
  attachment: Attachment;
  abort: AbortController;
  unsubscribe?: () => void;
  ready: boolean;
}
export class RecordedSession {
  readonly model: Model;
  readonly control: Control;
  readonly input: InputQueue;
  readonly displays = new Map<string, Display>();
  private ended = false;
  private failed = false;
  private starting?: Promise<TerminalIdentity>;
  private closing?: Promise<void>;
  private initialized: boolean;
  private receiving: boolean;
  constructor(
    readonly options: TerminalSource,
    readonly config: RecorderConfig,
    private emit: (message: RecorderMessage, owner?: string) => boolean,
    private release: () => void,
  ) {
    this.initialized = options.type === "create";
    this.receiving = this.initialized;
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
        output: (data) => {
          if (this.receiving) this.model.output(data);
        },
        resize: (cols, rows) => {
          if (this.receiving) this.model.resize(cols, rows);
        },
        dead: (code) => this.finish(code),
        fault: (error) => this.fault(error),
      },
      limits.interactionTimeout,
    );
    this.input = new InputQueue(this.control, this.model, config, (id, frame) => {
      this.frame(id, frame);
    });
  }
  start() {
    return (this.starting ??= this.initialize());
  }
  private notice(notice: TerminalNotice) {
    if (!this.initialized || this.ended || this.failed) return;
    try {
      if (
        !this.emit(
          { type: "notice", sessionId: this.options.sessionId, notice },
          `notice:${this.options.sessionId}`,
        )
      )
        console.error(`Terminal report dropped for ${this.options.sessionId}: IPC unavailable`);
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "limit_exceeded") throw error;
      console.error(`Terminal report dropped for ${this.options.sessionId}: ${error.message}`);
    }
  }
  private async initialize() {
    const identity = await this.control.start();
    if (!this.initialized) {
      await this.control.command(`delete-buffer -b ${webInputBuffer}`).catch((error: unknown) => {
        if (!isMissingInputBuffer(error)) throw error;
      });
      let publication: Promise<void> | undefined;
      await this.control.capture((snapshot) => {
        this.model.resize(snapshot.cols, snapshot.rows);
        this.model.output(Buffer.from(snapshot.data));
        publication = this.model.ordered(() => {
          if (this.failed || this.ended)
            throw new AppError("recording_unavailable", "Terminal ended or recording interrupted");
          // Synthetic restore stays silent; the first real report must publish its appearance.
          this.initialized = true;
        });
        this.receiving = true;
      });
      await publication;
      await this.model.checkpointNow();
      this.emit({
        type: "program.status",
        sessionId: this.options.sessionId,
        summary: this.model.programStatus.summary(),
      });
      await this.input.redraw();
      await this.model.checkpointNow();
    }
    if (this.failed || this.ended)
      throw new AppError("recording_unavailable", "Terminal ended or recording interrupted");
    return identity;
  }
  private frame(id: string, frame: TerminalFrame) {
    if (frame.type === "ready") {
      const display = this.displays.get(id);
      if (display) display.ready = true;
    }
    return this.emit(
      { type: "frame", sessionId: this.options.sessionId, attachmentId: id, frame },
      frame.type === "error" || frame.type === "ended" ? undefined : id,
    );
  }
  async attach(id: string, history: "retained" | "screen", historyGap: boolean) {
    if (this.ended || this.failed)
      throw new AppError("recording_unavailable", "Terminal recording is unavailable");
    if (this.displays.has(id)) throw new AppError("conflict", "Display is already attached");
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
      if (abort.signal.aborted) display.unsubscribe();
    } catch (error) {
      attachment.fail(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }
  private maybeRelease() {
    if (!this.closing && (this.ended || this.failed) && !this.displays.size) this.release();
  }
  private pressure() {
    if (this.ended || this.failed) return;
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
  private finish(exitCode: number | null) {
    void this.model.ordered(() => {
      if (this.ended || this.failed) return;
      this.model.finishProgramStatus();
      this.ended = true;
      void this.input.close();
      this.control.dispose();
      for (const display of this.displays.values()) display.attachment.end(exitCode);
      this.emit({ type: "ended", sessionId: this.options.sessionId, exitCode });
      void this.model.dispose();
      this.maybeRelease();
    });
  }
  fault(cause: unknown) {
    if (this.ended || this.failed) return;
    const error = cause instanceof Error ? cause : new Error(String(cause));
    this.failed = true;
    void this.input.close();
    this.control.dispose(error);
    const fault = new AppError("recording_unavailable", error.message);
    for (const display of this.displays.values()) display.attachment.fail(fault);
    this.emit({ type: "fault", sessionId: this.options.sessionId, error: asError(fault) });
    void this.model.dispose();
    this.maybeRelease();
  }
  async end() {
    await this.starting?.catch(() => {});
    await this.control.close();
    try {
      await tmux(
        this.options.socket,
        ["kill-server"],
        undefined,
        AbortSignal.timeout(limits.interactionTimeout),
      );
    } catch (error) {
      this.fault(error);
      throw error;
    }
    this.finish(null);
  }
  close() {
    if (this.closing) return this.closing;
    this.failed = true;
    const input = this.input.close();
    this.control.dispose();
    this.closing = (async () => {
      await this.starting?.catch(() => {});
      await Promise.all([input, this.control.close(), this.model.dispose()]);
    })();
    for (const display of this.displays.values()) display.attachment.close();
    return this.closing;
  }
}
