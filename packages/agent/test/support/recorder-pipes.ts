import { PassThrough, Writable, type Readable } from "node:stream";
import { once } from "node:events";
import { record, string } from "@kiteline/shared/protocol";
import { readLines } from "@kiteline/shared/protocol/stdio";

export interface RecorderPacket {
  value: Record<string, unknown>;
  type: string;
  sessionId?: string;
  requestType?: string;
  forward(replacement?: Record<string, unknown>): void;
  discard(): void;
}

interface RecorderRequestIdentity {
  type: string;
  sessionId?: string;
}

export class RecorderPipes {
  input?: (packet: RecorderPacket) => void;
  output?: (packet: RecorderPacket) => void;
  private requests = new Map<string, RecorderRequestIdentity>();
  private heldInputs = new Set<RecorderPacket>();
  private heldOutputs = new Set<RecorderPacket>();
  private stdin?: Writable;

  pauseInput(): () => Promise<void> {
    const stdin = this.stdin;

    if (!stdin) {
      throw new Error("Expected the recorder stdin pipe");
    }

    stdin.cork();

    return async (): Promise<void> => {
      const drained = stdin.writableNeedDrain ? once(stdin, "drain") : undefined;

      stdin.uncork();
      if (drained) {
        await drained;
      }
    };
  }

  release(): void {
    this.input = undefined;
    this.output = undefined;
    for (const packet of this.heldInputs) {
      packet.forward();
    }

    for (const packet of this.heldOutputs) {
      packet.forward();
    }
  }

  wrapInput(destination: Writable): Writable {
    const proxy = new Writable({
      write: (chunk: Buffer, _encoding: string, callback: (error?: Error | null) => void): void => {
        const value = record(JSON.parse(chunk.toString()));
        const type = string(value.type);
        const sessionId = typeof value.sessionId === "string" ? value.sessionId : undefined;

        if (typeof value.id === "string") {
          this.requests.set(value.id, { type, sessionId });
        }

        const packet: RecorderPacket = {
          value,
          type,
          sessionId,
          forward: (replacement?: Record<string, unknown>): void => {
            this.heldInputs.delete(packet);
            destination.write(replacement ? JSON.stringify(replacement) + "\n" : chunk);
          },
          discard: (): void => {
            this.heldInputs.delete(packet);
          },
        };

        this.heldInputs.add(packet);
        if (this.input) {
          this.input(packet);
        } else {
          packet.forward();
        }

        callback();
      },
      final: (callback): void => {
        destination.end(callback);
      },
    });

    destination.on("error", (error) => proxy.destroy(error));
    this.stdin = proxy;

    return proxy;
  }

  wrapOutput(source: Readable): Readable {
    const delivered = new PassThrough();
    let pendingLines = 0;

    const finish = (): void => {
      if (source.readableEnded && pendingLines === 0) {
        delivered.end();
      }
    };

    readLines(
      source,
      (line): void => {
        const value = record(JSON.parse(line.toString()));
        const type = string(value.type);
        const reply = type === "reply" ? record(value.reply) : undefined;
        const request = reply ? this.requests.get(string(reply.id)) : undefined;

        if (reply) {
          this.requests.delete(string(reply.id));
        }

        pendingLines++;

        const packet: RecorderPacket = {
          value,
          type,
          sessionId: typeof value.sessionId === "string" ? value.sessionId : request?.sessionId,
          requestType: request?.type,
          forward: (replacement): void => {
            this.heldOutputs.delete(packet);

            delivered.write(
              replacement
                ? JSON.stringify(replacement) + "\n"
                : Buffer.concat([line, Buffer.from("\n")]),
            );

            pendingLines--;
            finish();
          },
          discard: (): void => {
            this.heldOutputs.delete(packet);
            pendingLines--;
            finish();
          },
        };

        this.heldOutputs.add(packet);
        if (this.output) {
          this.output(packet);
        } else {
          packet.forward();
        }
      },
      (error) => delivered.destroy(error),
    );

    source.on("end", finish);

    return delivered;
  }
}
