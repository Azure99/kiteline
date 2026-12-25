import { parseWatchTarget, type BrowserWatchTarget } from "@kiteline/shared/protocol";
import type { BrowserControlMessage, BrowserEvent, Device } from "@kiteline/shared/protocol";
import { versionedPath } from "@kiteline/shared/protocol/client";
import { api } from "./api";
import { emit } from "./events";
import { webCompatible } from "./release";

export interface ConnectionSocket {
  readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent<ArrayBuffer | string>) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send(data: string): void;
  close(): void;
}

interface BrowserConnectionOptions {
  devices(signal: AbortSignal): Promise<{ devices: Device[] }>;
  socket(): ConnectionSocket;
  compatible(): boolean;
  visible(): boolean;
  message(message: BrowserEvent): void;
  opened(connection: BrowserConnectionOpened): void;
}

export interface BrowserConnectionSnapshot {
  status: "pending" | "connected" | "disconnected";
  devices?: Device[];
  // First connection keeps 0; each later disconnect and successful reconnect advances it.
  connectionGeneration?: number;
}

export interface BrowserConnectionOpened {
  initial: boolean;
}

export interface BrowserConnectionFrame {
  pong: boolean;
  snapshot: BrowserConnectionSnapshot;
}

interface TerminalConnectionObserver {
  inbound(frame: BrowserConnectionFrame): void;
  disconnected(): void;
  disconnect(): void;
}

const socketOpen = 1;
const pingIntervalMs = 15_000;
const unansweredProbeTimeoutMs = 10_000;
const establishmentTimeoutMs = 30_000;
const reconnectDelayMs = 1500;

export class BrowserConnection {
  private attempt = 0;
  private opened = false;
  private running = false;
  private socket?: ConnectionSocket;
  private abort?: AbortController;
  private deadline?: ReturnType<typeof setTimeout>;
  private waiting?: ReturnType<typeof setTimeout>;
  private reconnect?: ReturnType<typeof setTimeout>;
  private interval?: ReturnType<typeof setInterval>;
  private targets = new Set<BrowserWatchTarget>();
  private listeners = new Set<() => void>();
  private terminals = new Set<TerminalConnectionObserver>();
  private state: BrowserConnectionSnapshot = {
    status: "pending",
    connectionGeneration: 0,
  };

  constructor(private options: BrowserConnectionOptions) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);

    return () => {
      this.listeners.delete(listener);
    };
  };

  snapshot = (): BrowserConnectionSnapshot => this.state;

  observeTerminal(terminal: TerminalConnectionObserver): () => void {
    this.terminals.add(terminal);

    return () => {
      this.terminals.delete(terminal);
    };
  }

  start(): void {
    this.running = true;

    this.interval = setInterval(() => {
      if (this.options.visible()) {
        this.probe();
      }
    }, pingIntervalMs);

    void this.connect();
  }

  watch(target: BrowserWatchTarget): () => void {
    let registration: BrowserWatchTarget;

    try {
      registration = { deviceId: target.deviceId, ...parseWatchTarget(target) };
    } catch (error) {
      // A bad folder in a URL must not make the event connection fail on every reconnect.
      console.error("Workspace watch:", error);

      return () => {};
    }

    this.targets.add(registration);
    this.sendWatches();

    return () => {
      this.targets.delete(registration);
      this.sendWatches();
    };
  }

  private sendWatches(): void {
    if (this.socket) {
      this.send({ type: "watch.set", targets: this.options.visible() ? [...this.targets] : [] });
    }
  }

  probeAndSyncNotices(): void {
    this.sendWatches();
    if (!this.options.visible()) {
      return;
    }

    this.probe();
    this.send({ type: "notices.sync" });
  }

  probe = (): void => {
    if (this.socket?.readyState !== socketOpen) {
      return;
    }

    // Additional probes must not postpone the first unanswered probe's deadline.
    this.waiting ??= setTimeout(() => {
      this.waiting = undefined;
      this.retry();
      for (const terminal of this.terminals) {
        terminal.disconnect();
      }
    }, unansweredProbeTimeoutMs);

    this.send({ type: "ping" });
  };

  private publish(next: BrowserConnectionSnapshot): void {
    this.state = next;
    for (const listener of this.listeners) {
      listener();
    }
  }

  private send(message: BrowserControlMessage): void {
    if (this.socket?.readyState === socketOpen) {
      this.socket.send(JSON.stringify(message));
    }
  }

  private async connect(): Promise<void> {
    const attempt = ++this.attempt;

    this.abort = new AbortController();
    this.deadline = setTimeout(() => this.retry(), establishmentTimeoutMs);
    try {
      const result = await this.options.devices(this.abort.signal);

      if (!this.running || attempt !== this.attempt) {
        return;
      }

      this.publish({ ...this.state, devices: result.devices });
      clearTimeout(this.deadline);
      if (!this.options.compatible()) {
        this.retry();

        return;
      }

      const socket = this.options.socket();

      this.socket = socket;
      this.deadline = setTimeout(() => this.retry(), establishmentTimeoutMs);
      const current = (): boolean => this.running && attempt === this.attempt;

      socket.onopen = () => {
        if (!current()) {
          return;
        }

        clearTimeout(this.deadline);
        const initial = !this.opened;

        this.opened = true;

        this.publish({
          ...this.state,
          status: "connected",
          connectionGeneration: initial
            ? this.state.connectionGeneration
            : (this.state.connectionGeneration ?? 0) + 1,
        });

        this.sendWatches();
        this.options.opened({ initial });
        if (this.options.visible()) {
          this.probe();
        }
      };

      socket.onmessage = (event) => {
        if (!current()) {
          return;
        }

        clearTimeout(this.waiting);
        this.waiting = undefined;
        const message: BrowserEvent = JSON.parse(String(event.data));

        if (message.type === "devices.changed") {
          this.publish({ ...this.state, devices: message.devices });
        }

        this.options.message(message);
        const frame = { pong: message.type === "pong", snapshot: this.state };

        for (const terminal of this.terminals) {
          terminal.inbound(frame);
        }
      };

      socket.onerror = () => {
        if (current()) {
          this.retry();
        }
      };

      socket.onclose = () => {
        if (current()) {
          this.retry();
        }
      };
    } catch {
      if (this.running && attempt === this.attempt) {
        this.retry();
      }
    }
  }

  private clearAttempt(): void {
    this.attempt++;
    this.abort?.abort();
    clearTimeout(this.deadline);
    clearTimeout(this.waiting);
    this.waiting = undefined;
    const socket = this.socket;

    this.socket = undefined;
    socket?.close();
  }

  private retry(): void {
    this.clearAttempt();

    this.publish({
      ...this.state,
      status: "disconnected",
      connectionGeneration:
        this.state.status === "connected"
          ? (this.state.connectionGeneration ?? 0) + 1
          : this.state.connectionGeneration,
    });

    for (const terminal of this.terminals) {
      terminal.disconnected();
    }

    clearTimeout(this.reconnect);
    this.reconnect = setTimeout(() => void this.connect(), reconnectDelayMs);
  }

  versionChanged(): void {
    if (this.running && !this.options.compatible()) {
      this.retry();
    }
  }

  dispose(): void {
    this.running = false;
    this.opened = false;
    this.clearAttempt();
    clearTimeout(this.reconnect);
    clearInterval(this.interval);

    this.publish({
      status: "pending",
      connectionGeneration: 0,
    });

    for (const terminal of this.terminals) {
      terminal.disconnected();
    }
  }
}

export const browserConnection = new BrowserConnection({
  devices: (signal) => api<{ devices: Device[] }>("/api/devices", { signal }),
  socket: () => {
    const url = new URL(versionedPath("/api/events"), location.origin);

    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";

    return new WebSocket(url);
  },
  compatible: webCompatible,
  visible: () => document.visibilityState === "visible",
  message: (message) => emit("kiteline:event", message),
  opened: (connection) => emit("kiteline:connected", connection),
});
