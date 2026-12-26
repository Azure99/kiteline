import { AppError, limits } from "@kiteline/shared/protocol";
import { terminalOutputCost } from "@kiteline/shared/protocol/ipc";
import type { TerminalEvent, TerminalFrame } from "@kiteline/shared/protocol/ipc";
import type { Snapshot } from "./capture.js";

type Piece = Buffer | TerminalFrame;

interface AttachmentEvents {
  send(piece: Piece): boolean;
  onClose(): void;
  requestRedraw(): void;
}

interface Redraw {
  type: "redraw";
  frames?: Generator<Piece>;
  replacesOutput: boolean;
}

function eventCost(event: TerminalEvent): number {
  return terminalOutputCost(event.type === "output" ? event.data.length : 0);
}

function* chunks(data: Buffer): Generator<Buffer> {
  for (let offset = 0; offset < data.length; offset += limits.dataChunkBytes) {
    yield data.subarray(offset, offset + limits.dataChunkBytes);
  }
}

function* eventPieces(event: TerminalEvent): Generator<Piece> {
  if (event.type === "resize") {
    yield event;
  } else {
    yield* chunks(Buffer.from(event.data));
  }
}

function* restore(snapshot: Snapshot, historyLines: number): Generator<Piece> {
  yield {
    type: "restore.begin",
    cols: snapshot.cols,
    rows: snapshot.rows,
    historyLines,
    snapshotBytes: snapshot.data.length,
    ...(snapshot.encoding && { encoding: snapshot.encoding }),
    historyLimited: snapshot.historyLimited,
  };

  yield* chunks(snapshot.data);
  yield { type: "ready" };
}

export class Attachment {
  private preparing = true;
  private pieces?: Generator<Piece>;
  private skippedOutput = false;
  private held?: Piece;
  private pending: (TerminalEvent | Redraw | { type: "ended"; exitCode: number | null })[] = [];
  private pendingBytes = 0;
  private sent = 0;
  private consumed = 0;
  private closed = false;

  constructor(
    readonly id: string,
    private readonly events: AttachmentEvents,
  ) {}

  get needsRedraw(): boolean {
    return this.skippedOutput;
  }

  start(snapshot: Snapshot, historyLines: number): void {
    this.preparing = false;
    this.pieces = restore(snapshot, historyLines);
    this.pump();
  }

  queueRedraw(historyLines: number): (snapshot: Snapshot) => void {
    // A pending recovery may be the only thing bridging a gap in the live stream.
    // Its replacement must also cover all intervening output.
    const replacesOutput =
      this.skippedOutput ||
      this.pending.some((event) => event.type === "redraw" && event.replacesOutput);

    const redraw: Redraw = { type: "redraw", replacesOutput };

    this.skippedOutput = false;
    if (replacesOutput) {
      this.pending = [];
      this.pendingBytes = 0;
    } else {
      this.pending = this.pending.filter((event) => event.type !== "redraw");
    }

    this.pending.push(redraw);

    return (snapshot) => {
      redraw.frames = restore(snapshot, historyLines);
      this.pump();
    };
  }

  output(event: TerminalEvent): void {
    if (this.closed || this.skippedOutput) {
      return;
    }

    const bytes = eventCost(event);

    if (this.pendingBytes + bytes > limits.terminalDisplayBytes) {
      // Keep the active frame and any reserved capture. Even a large snapshot
      // must make progress while the application is still writing.
      this.pending = this.pending.filter((item) => item.type === "redraw");
      this.pendingBytes = 0;
      this.skippedOutput = true;
      this.pump();

      return;
    }

    this.pending.push(event);
    this.pendingBytes += bytes;
    this.pump();
  }

  end(exitCode: number | null) {
    if (!this.closed) {
      this.pending.push({ type: "ended", exitCode });
      this.pump();
    }
  }

  acknowledge(bytes: number) {
    if (bytes < this.consumed || bytes > this.sent) {
      this.fail(
        new AppError("invalid_argument", "Invalid terminal output consumption acknowledgement"),
      );

      return;
    }

    if (bytes === this.consumed) {
      return;
    }

    this.consumed = bytes;
    this.pump();
  }

  private next(): Piece | undefined {
    if (this.pieces) {
      const next = this.pieces.next();

      if (!next.done) {
        return next.value;
      }

      this.pieces = undefined;
    }

    const event = this.pending[0];

    if (!event) {
      return;
    }

    if (event.type === "redraw") {
      if (!event.frames) {
        return;
      }

      this.pending.shift();
      this.pieces = event.frames;

      return this.next();
    }

    this.pending.shift();
    if (event.type === "ended") {
      return event;
    }

    this.pendingBytes -= eventCost(event);
    this.pieces = eventPieces(event);

    return this.next();
  }

  private pump(): void {
    while (!this.preparing && !this.closed) {
      const piece = this.held ?? this.next();

      if (!piece) {
        if (this.skippedOutput && !this.pending.length && this.sent === this.consumed) {
          this.events.requestRedraw();
        }

        break;
      }

      const credit = terminalOutputCost(
        Buffer.isBuffer(piece) ? piece.length : Buffer.byteLength(JSON.stringify(piece)),
      );

      if (this.sent - this.consumed + credit > terminalOutstandingBytes) {
        this.held = piece;
        break;
      }

      this.held = undefined;
      if (!this.events.send(piece)) {
        this.fail(
          new AppError(
            "limit_exceeded",
            "Display transmission backlog exceeds the limit; reconnect",
          ),
        );

        return;
      }

      this.sent += credit;
      if (!Buffer.isBuffer(piece) && piece.type === "ended") {
        this.close();

        return;
      }
    }
  }

  fail(error: Error): void {
    if (this.closed) {
      return;
    }

    this.events.send({
      type: "error",
      code: error instanceof AppError ? error.code : "io_error",
      message: error.message,
    });

    this.close();
  }

  close() {
    if (this.closed) {
      return;
    }

    this.closed = true;
    this.pending = [];
    this.held = undefined;
    this.pieces = undefined;
    this.events.onClose();
  }
}

export const terminalOutstandingBytes = 256 * 1024;
