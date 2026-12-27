import { parseWatchTarget, type BrowserWatchTarget } from "@kiteline/shared/protocol";
import type {
  BrowserControlMessage,
  BrowserEvent,
  Device,
  RpcArguments,
  RpcResult,
  SessionRoster,
  SessionRosterMethod,
} from "@kiteline/shared/protocol";
import { versionedPath } from "@kiteline/shared/protocol/client";
import { api, apiError, rpcReply } from "./api";
import { newId } from "./id";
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
  rosters?: Record<string, SessionRoster>;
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
  private deviceListRequest?: AbortController;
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

  refreshWatchesAndProbe(): void {
    this.sendWatches();
    if (!this.options.visible()) {
      return;
    }

    this.probe();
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

  private receiveDevices(entries: Device[]): void {
    const rosters: BrowserConnectionSnapshot["rosters"] = {};
    const devices: Device[] = [];

    for (const { roster, ...device } of entries) {
      devices.push(device);
      const { id } = device;
      const previous = this.state.rosters?.[id];

      if (!roster) {
        if (previous) {
          rosters[id] = { ...previous, stale: true };
        }

        continue;
      }

      if (previous?.epoch === roster.epoch && previous.revision > roster.revision) {
        rosters[id] = previous;
        continue;
      }

      if (roster.sessions) {
        rosters[id] = roster;
      } else {
        rosters[id] = {
          ...roster,
          sessions: previous?.sessions,
          ended: previous?.ended,
          stale: true,
        };
      }
    }

    this.publish({ ...this.state, devices, rosters });
  }

  private applySessionChange(event: Extract<BrowserEvent, { type: "sessions.changed" }>): void {
    const { deviceId, sessionId, workspaceId, info, revision } = event;
    const current = this.state.rosters?.[deviceId];

    // Even an offline row can lose a pending notice. Keep its stale flag across the update.
    if (!current?.sessions || revision <= current.revision) {
      return;
    }

    const sessions = [...current.sessions];
    const index = sessions.findIndex((session) => session.id === sessionId);

    if (info) {
      const row = { ...info, id: sessionId, workspaceId, revision };

      if (index < 0) {
        sessions.push(row);
      } else {
        sessions[index] = row;
      }
    } else if (index >= 0) {
      sessions.splice(index, 1);
    }

    const ended = current.ended?.filter((session) => session.id !== sessionId) ?? [];

    if (event.ended) {
      ended.push(event.ended);
    }

    this.acceptRoster(deviceId, { ...current, revision, sessions, ended });
  }

  private acceptRoster(deviceId: string, value: SessionRoster): void {
    this.publish({
      ...this.state,
      rosters: { ...this.state.rosters, [deviceId]: value },
    });
  }

  async sessionRpc<A extends RpcArguments<SessionRosterMethod>>(
    deviceId: string,
    ...args: A
  ): Promise<RpcResult<A[0]>> {
    const attempt = this.attempt;
    const epochAtRequest = this.state.rosters?.[deviceId]?.epoch;
    const reply = await rpcReply(deviceId, newId(), args);
    const current = this.state.rosters?.[deviceId];
    const roster = reply.roster;

    // Either the receipt or the event stream can be the first to reach a new server.
    if (attempt === this.attempt && current && roster?.sessions) {
      if (current.epoch === roster.epoch) {
        if (
          roster.revision > current.revision ||
          (current.stale && roster.revision === current.revision)
        ) {
          this.acceptRoster(deviceId, roster);
        }
      } else if (current.epoch === epochAtRequest) {
        this.retry();
        this.acceptRoster(deviceId, roster);
      }
    }

    if (reply.outcome !== "succeeded") {
      throw apiError(reply.error, reply.outcome, reply.result);
    }

    return reply.result;
  }

  private async connect(): Promise<void> {
    const attempt = ++this.attempt;

    this.deviceListRequest = new AbortController();
    this.deadline = setTimeout(() => this.retry(), establishmentTimeoutMs);
    try {
      const result = await this.options.devices(this.deviceListRequest.signal);

      if (!this.running || attempt !== this.attempt) {
        return;
      }

      this.receiveDevices(result.devices);
      this.deviceListRequest = undefined;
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
          this.receiveDevices(message.devices);
        } else if (message.type === "sessions.changed") {
          this.applySessionChange(message);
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
    this.deviceListRequest?.abort();
    this.deviceListRequest = undefined;
    clearTimeout(this.deadline);
    clearTimeout(this.waiting);
    this.waiting = undefined;
    const socket = this.socket;

    this.socket = undefined;
    socket?.close();
  }

  private retry(): void {
    this.clearAttempt();

    const { rosters } = this.state;

    this.publish({
      ...this.state,
      status: "disconnected",
      rosters:
        rosters &&
        Object.fromEntries(
          Object.entries(rosters).map(([id, current]) => [id, { ...current, stale: true }]),
        ),
      connectionGeneration:
        this.state.status === "connected"
          ? (this.state.connectionGeneration ?? 0) + 1
          : this.state.connectionGeneration,
    });

    for (const terminal of this.terminals) {
      terminal.disconnected();
    }

    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    clearTimeout(this.reconnect);
    if (this.options.compatible()) {
      this.reconnect = setTimeout(() => void this.connect(), reconnectDelayMs);
    }
  }

  versionChanged(): void {
    // The recovery request may have reported the new version in its headers. Keep its body.
    if (!this.running || this.deviceListRequest) {
      return;
    }

    if (!this.socket) {
      this.scheduleReconnect();
    } else if (!this.options.compatible()) {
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
  devices: (signal) => api<{ devices: Device[] }>("/api/devices?sessions=1", { signal }),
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
