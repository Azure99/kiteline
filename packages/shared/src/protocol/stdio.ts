import type { Readable, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { AppError, limits } from "./index.js";

export function readLines(
  stream: Readable,
  onLine: (line: Buffer) => void,
  onError: (error: Error) => void,
) {
  let partial = Buffer.alloc(0);

  const data = (chunk: Buffer) => {
    try {
      const buffer = partial.length ? Buffer.concat([partial, chunk]) : chunk;
      let offset = 0;
      let end: number;

      while ((end = buffer.indexOf(10, offset)) !== -1) {
        if (end - offset > limits.controlMessageBytes) {
          throw new AppError("limit_exceeded", "Control line exceeds the size limit");
        }

        onLine(buffer.subarray(offset, end));
        offset = end + 1;
      }

      partial = Buffer.from(buffer.subarray(offset));
      if (partial.length > limits.controlMessageBytes) {
        throw new AppError("limit_exceeded", "Control line exceeds the size limit");
      }
    } catch (error) {
      stream.off("data", data);
      onError(error instanceof Error ? error : new Error(String(error)));
    }
  };

  stream.on("data", data);
  stream.on("error", onError);

  return () => {
    stream.off("data", data);
    stream.off("error", onError);
    partial = Buffer.alloc(0);
  };
}

export class JsonWriter {
  private queue: { owner: string; data: string; bytes: number }[] = [];
  private bytes = new Map<string, number>();
  private blocked = false;
  private accepting: boolean = true;
  constructor(private stream: Writable) {
    stream.on("drain", this.drain);
  }

  send(
    message: unknown,
    owner = "",
    maxPendingBytes: number = limits.terminalPendingBytes,
  ): boolean {
    const data = JSON.stringify(message) + "\n";
    const bytes = Buffer.byteLength(data);

    if (bytes > limits.controlMessageBytes) {
      throw new AppError("limit_exceeded", "IPC message exceeds the size limit");
    }

    if (!this.accepting || this.stream.destroyed) {
      return false;
    }

    const pending = this.bytes.get(owner) ?? 0;

    if (pending + bytes > maxPendingBytes) {
      return false;
    }

    this.queue.push({ owner, data, bytes });
    this.bytes.set(owner, pending + bytes);
    this.flush();

    return true;
  }

  discard(owner: string) {
    this.queue = this.queue.filter((item) => item.owner !== owner);
    this.bytes.delete(owner);
  }

  private drain = () => {
    this.blocked = false;
    this.flush();
  };

  private flush(): void {
    while (!this.blocked && this.queue.length) {
      const item = this.queue.shift()!;
      const remaining = this.bytes.get(item.owner)! - item.bytes;

      if (remaining) {
        this.bytes.set(item.owner, remaining);
      } else {
        this.bytes.delete(item.owner);
      }

      this.blocked = !this.stream.write(item.data);
    }

    if (!this.accepting && !this.queue.length) {
      this.stream.end();
    }
  }

  async drainAndClose(timeoutMs: number): Promise<void> {
    this.accepting = false;
    const signal: AbortSignal = AbortSignal.timeout(timeoutMs);

    try {
      this.flush();
      await finished(this.stream, { readable: false, cleanup: true, signal });
    } catch (error) {
      if (signal.aborted) {
        throw new AppError("timeout", `timed out after ${timeoutMs} ms draining IPC output`);
      }

      throw error;
    } finally {
      this.close();
    }
  }

  close(): void {
    this.accepting = false;
    this.stream.off("drain", this.drain);
    this.queue = [];
    this.bytes.clear();
  }
}
