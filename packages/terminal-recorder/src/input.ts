import type {
  TerminalOperation,
  TerminalPosition,
  InputPosition,
  SessionInput,
} from "@kiteline/shared/protocol";
import { AppError, OperationError, asError } from "@kiteline/shared/protocol";
import { setTimeout as delay } from "node:timers/promises";
import { normalizePaste } from "@kiteline/shared/terminal";
import { tmux } from "@kiteline/shared/terminal/node";
import type { InputDecision, RecorderConfig, TerminalFrame } from "@kiteline/shared/protocol/ipc";
import type { Control } from "./control.js";
import type { Model } from "./model.js";
import type { RecorderShutdown } from "./shutdown.js";

export const webInputBuffer = "kiteline-web-input";
export function isMissingInputBuffer(error: unknown) {
  return (
    error instanceof AppError &&
    error.code === "command_failed" &&
    error.message === `unknown buffer: ${webInputBuffer}`
  );
}

interface BytesRequest {
  type: "bytes";
  data: Buffer;
  paste: boolean;
  enter: boolean;
  requireBracketed?: boolean;
}

interface KeyRequest {
  type: "key";
  key: Extract<SessionInput, { type: "key" }>["key"];
}

interface ResizeRequest {
  type: "resize";
  cols: number;
  rows: number;
}

type Request = BytesRequest | KeyRequest | ResizeRequest;

interface WebInput {
  kind: "web";
  attachmentId: string;
  request: BytesRequest | ResizeRequest;
}

type RpcResult =
  | { before: TerminalPosition; input: InputPosition }
  | { cols: number; rows: number };

interface RpcCompletion {
  deadline: number;
  started: boolean;
  abort: AbortController;
  timer?: NodeJS.Timeout;
  resolve: (result: RpcResult) => void;
  reject: (error: unknown) => void;
}

interface PendingInput {
  id: string;
  resumeDrain?: () => void;
}

interface RpcInput extends PendingInput {
  kind: "rpc";
  request: Request;
  ifInput?: InputPosition;
  completion: RpcCompletion;
}

interface RedrawInput extends PendingInput {
  kind: "redraw";
  resolve: () => void;
  reject: (error: unknown) => void;
}

type Input = WebInput | RpcInput | RedrawInput;

const inputCommandBytes = 32;
const redrawDwellMs = 80;

const requestCost = (request: Request) =>
  request.type === "bytes" ? request.data.length + (request.enter ? 1 : 0) : inputCommandBytes;

const cost = (item: Input) =>
  item.kind === "redraw" ? inputCommandBytes : requestCost(item.request);

export class InputQueue {
  private queue: Input[] = [];
  private bytes = 0;
  private running?: Promise<void>;
  private abort = new AbortController();
  private get closed() {
    return this.abort.signal.aborted;
  }

  constructor(
    private control: Control,
    private model: Model,
    private config: RecorderConfig,
    private shutdown: RecorderShutdown,
    private report: (id: string, frame: TerminalFrame) => void,
    private requestStart: (id: string) => void,
  ) {}

  input(attachmentId: string, data: Buffer, paste = false) {
    if (this.closed || !data.length) {
      return;
    }

    if (this.bytes + data.length > this.config.terminalInputBytes) {
      this.reject(
        attachmentId,
        new AppError("limit_exceeded", "Terminal input exceeds the capacity limit"),
        "failed",
      );

      return;
    }

    const last = this.queue.at(-1);

    if (
      !paste &&
      last?.kind === "web" &&
      last.request.type === "bytes" &&
      !last.request.paste &&
      last.attachmentId === attachmentId
    ) {
      last.request.data = Buffer.concat([last.request.data, data]);
    } else {
      this.queue.push({
        kind: "web",
        attachmentId,
        request: { type: "bytes", data, paste, enter: false },
      });
    }

    this.bytes += data.length;
    void this.run();
  }

  paste(attachmentId: string, text: string) {
    this.input(attachmentId, Buffer.from(normalizePaste(text)), true);
  }

  resize(attachmentId: string, cols: number, rows: number) {
    if (this.closed) {
      return;
    }

    const last = this.queue.at(-1);

    if (
      last?.kind === "web" &&
      last.request.type === "resize" &&
      last.attachmentId === attachmentId
    ) {
      last.request.cols = cols;
      last.request.rows = rows;
    } else {
      if (this.bytes + inputCommandBytes > this.config.terminalInputBytes) {
        this.reject(attachmentId, new AppError("busy", "Terminal input queue is full"), "failed");

        return;
      }

      this.queue.push({ kind: "web", attachmentId, request: { type: "resize", cols, rows } });
      this.bytes += inputCommandBytes;
    }

    void this.run();
  }

  detach(id: string) {
    this.queue = this.queue.filter((item) => {
      if (item.kind !== "web" || item.attachmentId !== id) {
        return true;
      }

      this.bytes -= cost(item);

      return false;
    });
  }

  applyInputDecision(id: string, decision: InputDecision): void {
    if (decision === "start") {
      const head: Input | undefined = this.queue[0];

      if (head && head.kind !== "web" && head.id === id) {
        head.resumeDrain?.();
      }

      return;
    }

    const item: Input | undefined = this.queue.find(
      (pending: Input): boolean => pending.kind !== "web" && pending.id === id,
    );

    if (!item || item.kind === "web") {
      return;
    }

    this.removeQueued(item);

    const error: AppError =
      decision === "timeout"
        ? new AppError("timeout", "Terminal request timed out before execution")
        : new AppError("cancelled", "Terminal request cancelled before execution");

    if (item.kind === "redraw") {
      item.reject(error);
    } else {
      this.failRpc(item, error);
    }
  }

  redraw(id: string): Promise<void> {
    if (this.closed) {
      return Promise.reject(new AppError("recording_unavailable", "Recording interrupted"));
    }

    if (this.bytes + inputCommandBytes > this.config.terminalInputBytes) {
      return Promise.reject(new AppError("busy", "Terminal input queue is full"));
    }

    return new Promise<void>((resolve, reject) => {
      this.queue.push({ kind: "redraw", id, resolve, reject });
      this.bytes += inputCommandBytes;
      void this.run();
    });
  }

  private async executeRedraw() {
    const { cols, rows } = this.model;

    try {
      await this.control.resize(cols, rows + 1);
      await this.model.waitForSize(cols, rows + 1, this.control.schedule, this.control.signal);
      await delay(redrawDwellMs);
    } finally {
      await this.control.resize(cols, rows);
      await this.model.waitForSize(cols, rows, this.control.schedule, this.control.signal);
    }
  }

  private async inject(
    data: Buffer,
    signal: AbortSignal,
    options: {
      paste?: boolean;
      enter?: boolean;
      requireBracketed?: boolean;
      ifInput?: InputPosition;
    },
  ): Promise<InputPosition> {
    const identity = this.control.identity;

    if (!identity) {
      throw new AppError("busy", "Terminal creation is not complete");
    }

    const epoch = this.control.epoch;
    const condition = options.ifInput;

    if (condition && condition.epoch !== epoch) {
      throw new OperationError("conflict", "Terminal input position has changed", "failed");
    }

    try {
      // load-buffer needs its own stdin; the persistent control client cannot supply it.
      const args: string[] = [];

      if (data.length) {
        args.push("load-buffer", "-b", webInputBuffer, "-", ";");
      }

      args.push("paste-buffer", "-r", "-d", "-G", epoch, "-t", identity.paneId);
      if (data.length) {
        args.push("-b", webInputBuffer);
      }

      if (condition) {
        args.push("-I", String(condition.inputSeq));
      }

      if (options.requireBracketed) {
        args.push("-B");
      }

      if (options.paste) {
        args.push("-p");
      }

      if (options.enter) {
        args.push("-e");
      }

      const reply = await tmux(identity.socket, args, {
        input: data,
        cancelInput: signal,
        deadline: this.shutdown.commandDeadline(),
      });

      switch (reply.trim()) {
        case "refused conflict":
          throw new OperationError("conflict", "Terminal input position has changed", "failed");
        case "refused bracketed-paste-required":
          throw new OperationError("unsupported", "Bracketed paste is disabled", "failed");
        case "refused input-disabled":
          throw new OperationError("unsupported", "Terminal input is disabled", "failed");
      }

      if (!/^\d+$/.test(reply.trim()) || !Number.isSafeInteger(Number(reply))) {
        throw new AppError("io_error", "tmux did not return the input position");
      }

      return { epoch, inputSeq: Number(reply) };
    } catch (error) {
      await tmux(identity.socket, ["delete-buffer", "-b", webInputBuffer], {
        deadline: this.shutdown.commandDeadline(),
      }).catch((cleanupError: unknown) => {
        if (!isMissingInputBuffer(cleanupError)) {
          console.error(
            `Could not delete input buffer ${webInputBuffer} on ${identity.socket}: ${asError(cleanupError).message}`,
          );
        }
      });

      throw error;
    }
  }

  operation(operation: TerminalOperation & { id: string }): Promise<RpcResult> {
    if (this.closed) {
      return Promise.reject(new AppError("recording_unavailable", "Recording interrupted"));
    }

    let request: Request;

    if (operation.type === "session.resize") {
      request = { type: "resize", cols: operation.cols, rows: operation.rows };
    } else {
      const input = operation.input;

      if (input.type === "key") {
        request = { type: "key", key: input.key };
      } else {
        const paste = input.type === "paste";

        request = {
          type: "bytes",
          data: Buffer.from(paste ? normalizePaste(input.text) : input.text),
          paste,
          enter: input.enter === true,
          requireBracketed: input.type === "paste" && input.requireBracketed,
        };
      }
    }

    const bytes = requestCost(request);

    if (this.bytes + bytes > this.config.terminalInputBytes) {
      return Promise.reject(
        new AppError("limit_exceeded", "Terminal input exceeds the capacity limit"),
      );
    }

    return new Promise<RpcResult>((resolve, reject) => {
      const item: RpcInput = {
        kind: "rpc",
        id: operation.id,
        request,
        ifInput: operation.type === "session.send" ? operation.ifInput : undefined,
        completion: {
          deadline: operation.deadline,
          started: false,
          abort: new AbortController(),
          resolve,
          reject,
        },
      };

      item.completion.timer = setTimeout(
        () => this.expireRpc(item),
        Math.max(0, operation.deadline - Date.now()),
      );

      this.queue.push(item);
      this.bytes += bytes;
      void this.run();
    });
  }

  private assertRpcActive(completion: RpcCompletion, signal: AbortSignal) {
    signal.throwIfAborted();
    if (Date.now() >= completion.deadline) {
      throw new AppError("timeout", "Terminal operation deadline expired");
    }
  }

  private async executeRpc(item: RpcInput) {
    const { completion } = item;
    const signal = AbortSignal.any([completion.abort.signal, this.abort.signal]);

    try {
      this.assertRpcActive(completion, signal);
      const before = this.model.position();

      completion.started = true;
      const result = await this.executeRequest(item, signal);

      if ("inputSeq" in result) {
        completion.resolve({ before, input: result });
      } else {
        completion.resolve(result);
      }
    } finally {
      clearTimeout(completion.timer);
    }
  }

  private async executeRequest(item: WebInput | RpcInput, signal: AbortSignal) {
    const { request } = item;
    const ifInput = item.kind === "rpc" ? item.ifInput : undefined;

    if (request.type === "resize") {
      // Web commands and size observation retain the Control lifetime; RPC adds its deadline.
      await this.control.resize(
        request.cols,
        request.rows,
        item.kind === "rpc" ? signal : undefined,
      );

      if (item.kind === "rpc") {
        this.assertRpcActive(item.completion, signal);
      }

      await this.model.waitForSize(
        request.cols,
        request.rows,
        this.control.schedule,
        item.kind === "rpc" ? signal : this.control.signal,
      );

      return { cols: request.cols, rows: request.rows };
    }

    if (request.type === "key") {
      const key = request.key;

      const keys = {
        Enter: "\r",
        Escape: "\x1b",
        CtrlC: "\x03",
        Tab: "\t",
        PageUp: "\x1b[5~",
        PageDown: "\x1b[6~",
      };

      let text: string;

      if (key === "Up" || key === "Down") {
        const [applicationCursor] = await this.control.command(
          "display-message -p '#{keypad_cursor_flag}'",
        );

        const prefix = applicationCursor === "1" ? "O" : "[";
        const direction = key === "Up" ? "A" : "B";

        text = `\x1b${prefix}${direction}`;
      } else {
        text = keys[key];
      }

      return this.inject(Buffer.from(text), signal, { ifInput });
    }

    if (!request.data.length && request.enter) {
      return this.inject(Buffer.from("\r"), signal, {
        ifInput,
        requireBracketed: request.requireBracketed,
      });
    }

    return this.inject(request.data, signal, {
      ifInput,
      paste: request.paste,
      enter: request.enter,
      requireBracketed: request.requireBracketed,
    });
  }

  private removeQueued(item: RpcInput | RedrawInput): void {
    const index = this.queue.indexOf(item);

    if (index !== -1) {
      this.queue.splice(index, 1);
      this.bytes -= cost(item);
      item.resumeDrain?.();
    }
  }

  private expireRpc(item: RpcInput): void {
    this.removeQueued(item);
    // A reply can expire while drain still awaits the actual tmux client and its cleanup.
    const error = new AppError("timeout", "Terminal operation deadline expired");

    item.completion.abort.abort(error);
    this.failRpc(item, error);
  }

  private failRpc(item: RpcInput, cause: unknown) {
    const { completion } = item;

    clearTimeout(completion.timer);
    const error = asError(cause);

    const refused = cause instanceof OperationError && cause.outcome === "failed";
    const outcome = completion.started && !refused ? "unknown" : "failed";

    completion.reject(new OperationError(error.code, error.message, outcome));
  }

  private reject(id: string, error: unknown, outcome: "failed" | "unknown") {
    this.report(id, { type: "input.error", ...asError(error), outcome });
  }

  private run() {
    if (this.running || this.closed) {
      return;
    }

    this.running = this.drain().finally(() => {
      this.running = undefined;
    });

    return this.running;
  }

  private async drain() {
    while (!this.closed && this.queue.length) {
      // Merge adjacent Web resizes and let a same-turn detach withdraw pending input.
      await Promise.resolve();
      if (this.closed || !this.queue.length) {
        break;
      }

      const item: Input = this.queue[0]!;

      if (item.kind !== "web") {
        // Keep the head charged and cancellable until the agent admits it.
        await new Promise<void>((resume: () => void): void => {
          item.resumeDrain = resume;
          this.requestStart(item.id);
        });

        if (this.queue[0] !== item) {
          continue;
        }
      }

      this.queue.shift();

      try {
        if (item.kind === "rpc") {
          await this.executeRpc(item);
        } else if (item.kind === "redraw") {
          await this.executeRedraw();
          item.resolve();
        } else {
          await this.executeRequest(item, this.abort.signal);
        }
      } catch (error) {
        if (item.kind === "rpc") {
          this.failRpc(item, error);
        } else if (item.kind === "redraw") {
          item.reject(error);
        } else {
          const refused = error instanceof OperationError && error.outcome === "failed";

          this.reject(item.attachmentId, error, refused ? "failed" : "unknown");
        }
      } finally {
        this.bytes -= cost(item);
      }
    }
  }

  close() {
    this.abort.abort(new AppError("cancelled", "Terminal closed"));
    for (const item of this.queue.splice(0)) {
      this.bytes -= cost(item);
      if (item.kind !== "web") {
        item.resumeDrain?.();
      }

      if (item.kind === "rpc") {
        this.failRpc(item, new AppError("cancelled", "Terminal closed"));
      } else if (item.kind === "redraw") {
        item.reject(new AppError("cancelled", "Terminal closed"));
      }
    }

    return this.running ?? Promise.resolve();
  }
}
