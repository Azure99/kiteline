import { ApiError } from "@kiteline/shared/protocol/client";
import type { ChannelParams, ChannelReady, TerminalMeta } from "@kiteline/shared/protocol";
import type { ConnectionSocket } from "../lib/browser-connection";
import { cancelChannel, openChannel } from "../lib/api";
import { requestOnRecovery } from "../lib/recovery-request";

export function openTerminalChannel(
  deviceId: string,
  params: ChannelParams["terminal.attach"],
  signal?: AbortSignal,
): Promise<ChannelReady<TerminalMeta>> {
  return requestOnRecovery({
    signal,
    request: (signal) => openChannel(deviceId, "terminal.attach", params, signal),
    releaseLate: (channel) => {
      void cancelChannel(channel.channelId).catch(() => {});
    },
  });
}

interface TerminalConnectionOptions {
  open(signal: AbortSignal): Promise<ChannelReady<TerminalMeta>>;
  socket(channel: ChannelReady<TerminalMeta>): ConnectionSocket;
  cancel(channelId: string): void;
  message(data: ArrayBuffer | string): void;
  failed(error: unknown, failure: { transport: boolean }): void;
}

const establishmentTimeoutMs = 30_000;

export class TerminalConnection {
  private stopped = false;
  private abort?: AbortController;
  private socket?: ConnectionSocket;
  private channelId?: string;
  private deadline?: ReturnType<typeof setTimeout>;

  constructor(private options: TerminalConnectionOptions) {}

  private startDeadline(): void {
    clearTimeout(this.deadline);
    this.deadline = setTimeout(() => this.disconnect(), establishmentTimeoutMs);
  }

  async start(): Promise<void> {
    this.abort = new AbortController();
    this.startDeadline();

    try {
      const channel = await this.options.open(this.abort.signal);

      if (this.stopped) {
        this.options.cancel(channel.channelId);

        return;
      }

      this.channelId = channel.channelId;
      const socket = this.options.socket(channel);

      this.socket = socket;
      this.startDeadline();
      const current = () => !this.stopped;

      socket.onmessage = (event) => {
        if (current()) {
          this.options.message(event.data);
        }
      };

      socket.onerror = socket.onclose = () => {
        if (current()) {
          this.disconnect();
        }
      };
    } catch (error) {
      if (!this.stopped) {
        this.fail(error);
      }
    }
  }

  renewRestoreDeadline(): void {
    if (!this.stopped && this.deadline !== undefined) {
      this.startDeadline();
    }
  }

  ready(): void {
    clearTimeout(this.deadline);
    this.deadline = undefined;
  }

  private fail(error: unknown): void {
    this.dispose();

    this.options.failed(error, {
      transport:
        error instanceof ApiError ? error.category === "connection" : error instanceof TypeError,
    });
  }

  disconnect(): void {
    if (this.stopped) {
      return;
    }

    this.dispose();
    this.options.failed(undefined, { transport: true });
  }

  dispose(): void {
    this.stopped = true;
    this.abort?.abort();
    clearTimeout(this.deadline);
    const socket = this.socket;

    this.socket = undefined;
    socket?.close();
    if (this.channelId) {
      this.options.cancel(this.channelId);
    }

    this.channelId = undefined;
  }
}
