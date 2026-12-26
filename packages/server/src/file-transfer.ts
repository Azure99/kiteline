import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebSocket } from "ws";
import {
  AppError,
  asError,
  errorReply,
  integer,
  limits,
  record,
  type FileMeta,
  type Reply,
  type FileReadPurpose,
  type FileWritePurpose,
} from "@kiteline/shared/protocol";
import { consumeFileFrames, sendFileFrame } from "@kiteline/shared/protocol/file-stream";
import { checkReply, parseReplyError } from "./agent-messages.js";
import { failure, closeIfBodyUnread, json } from "./http.js";

interface FileTransferOptions {
  kind: "file.read" | "file.write";
  meta: FileMeta;
  socket: WebSocket;
  request: IncomingMessage;
  response: ServerResponse;
  fail: (error: unknown) => void;
  release: () => void;
  recordResult?: (reply: Reply) => void;
  id: string;
  purpose: FileReadPurpose | FileWritePurpose;
}

export class FileTransfer {
  private readonly controller = new AbortController();
  private readComplete = false;
  private resultReceived = false;
  private received = 0;
  private ended = false;
  private timer: NodeJS.Timeout;
  private frames: ReturnType<typeof consumeFileFrames>;
  constructor(private options: FileTransferOptions) {
    const { socket, response, fail, release } = options;

    this.timer = setTimeout(
      () => fail(new AppError("timeout", "File transfer timed out with no progress")),
      limits.fileIdleTimeout,
    );

    this.frames = consumeFileFrames(
      socket,
      (frame) => this.receive(frame.data, frame.binary),
      fail,
      this.controller.signal,
    );

    const failInterruptedRequest = (error: Error): void => {
      if (options.kind === "file.write" && options.request.complete) {
        return;
      }

      fail(error);
    };

    response.once("error", failInterruptedRequest);
    response.once("finish", release);

    response.once("close", () => {
      if (response.writableFinished || this.resultReceived) {
        release();
      } else {
        failInterruptedRequest(new AppError("cancelled", "File request closed"));
      }
    });
  }

  get awaitingWriteResult(): boolean {
    return this.ended && !this.resultReceived;
  }

  async start() {
    const { kind, meta, socket, request, response, fail } = this.options;
    const { signal } = this.controller;

    try {
      if (kind === "file.read" && !meta.size) {
        this.readComplete = true;
      }

      await sendFileFrame(socket, JSON.stringify({ type: "start" }), signal);
      if (kind === "file.read") {
        if (!meta.size) {
          this.headers();
          response.end();
        }

        return;
      }

      for await (const chunk of request) {
        const bytes = chunk as Buffer;

        if (this.received + bytes.length > meta.size) {
          throw new AppError("invalid_argument", "Body exceeds the declared length");
        }

        for (let offset = 0; offset < bytes.length; offset += limits.dataChunkBytes) {
          await sendFileFrame(
            socket,
            bytes.subarray(offset, offset + limits.dataChunkBytes),
            signal,
          );

          this.timer.refresh();
        }

        this.received += bytes.length;
      }

      if (this.received !== meta.size) {
        throw new AppError("invalid_argument", "Body is shorter than the declared length");
      }

      this.ended = true;
      await sendFileFrame(socket, JSON.stringify({ type: "end" }), signal);
    } catch (error) {
      if (!signal.aborted) {
        fail(error);
      }
    }
  }

  private headers() {
    const { purpose, meta, response } = this.options;

    closeIfBodyUnread(response);

    let contentType: string;

    if (purpose === "image" || purpose === "open") {
      contentType = meta.contentType;
    } else if (purpose === "download") {
      contentType = "application/octet-stream";
    } else {
      contentType = "text/plain; charset=utf-8";
    }

    response.writeHead(200, {
      "content-type": contentType,
      "content-length": meta.size,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...(purpose === "download"
        ? {
            "content-disposition": `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(meta.filename).replace(/[!'()*]/g, (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase())}`,
          }
        : {}),
    });
  }

  private async receive(data: Buffer, binary: boolean) {
    const { kind, meta, response } = this.options;

    if (!binary) {
      const message = record(JSON.parse(data.toString()));

      let reply: Reply;

      if (message.type === "error") {
        const error = parseReplyError(message);

        if (!this.awaitingWriteResult) {
          throw error;
        }

        reply = errorReply(this.options.id, error);
      } else if (this.awaitingWriteResult && message.type === "result") {
        reply = checkReply(record(message.reply));
      } else {
        throw new AppError("invalid_argument", "Invalid file result frame");
      }

      this.resultReceived = true;
      this.options.recordResult?.(reply);
      if (response.destroyed) {
        this.options.release();
      } else {
        json(response, 200, reply);
      }

      return;
    }

    if (kind !== "file.read" || this.readComplete) {
      throw new AppError("invalid_argument", "Invalid file body frame");
    }

    const total = this.received + data.length;

    integer(total, "file bytes", 0, meta.size);
    if (!response.headersSent) {
      this.headers();
    }

    this.received = total;
    this.readComplete = total === meta.size;
    if (data.length) {
      this.timer.refresh();
    }

    if (!response.write(data)) {
      await once(response, "drain", { signal: this.controller.signal });
    }

    if (this.readComplete) {
      response.end();
    }
  }

  private stop(reason: unknown) {
    this.controller.abort(reason);
    clearTimeout(this.timer);
    void this.frames.close();
  }

  finish() {
    this.stop(new AppError("cancelled", "File request completed"));
  }

  abort(error: unknown) {
    const { kind, id, request, response } = this.options;

    this.stop(error);
    if (kind === "file.write" && !this.resultReceived) {
      const reply: Reply = {
        id,
        outcome: this.ended ? "unknown" : "failed",
        error: asError(error),
      };

      this.options.recordResult?.(reply);
      if (!response.destroyed) {
        json(response, 200, reply);
      }
    } else if (!response.writableFinished && !response.destroyed) {
      failure(response, error);
    }

    if (!request.complete) {
      if (response.writableFinished || response.destroyed) {
        request.destroy();
      } else {
        const destroy = () => request.destroy();

        response.once("finish", destroy);
        response.once("close", destroy);
      }
    }
  }

  async sourceClosed() {
    await this.frames.drain();
    if (!this.controller.signal.aborted && !this.readComplete && !this.resultReceived) {
      this.options.fail(new AppError("offline", "Device data connection closed"));
    }
  }
}
