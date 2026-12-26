import { terminalSlowDisplayReason } from "@kiteline/shared/protocol/ipc";
import { ApiError } from "@kiteline/shared/protocol/client";
import { deviceDisplayState } from "../devices/device-display-state";
import type { BrowserConnection, BrowserConnectionSnapshot } from "../lib/browser-connection";
import type { DisplayState } from "./display";

export function isConnectionInterruption(state: DisplayState): boolean {
  if (state.status !== "error") {
    return false;
  }

  if (state.notice === "connectionLost") {
    return true;
  }

  return state.error instanceof ApiError && state.error.code === "offline";
}

export function automaticHistory(state: DisplayState): "retained" | "screen" | undefined {
  if (isConnectionInterruption(state)) {
    return "retained";
  }

  if (state.status !== "error" || !(state.error instanceof ApiError)) {
    return;
  }

  if (state.error.code === "recording_unavailable") {
    return "retained";
  }

  if (state.error.code !== "limit_exceeded") {
    return;
  }

  const details = state.error.details;

  if (!details || typeof details !== "object") {
    return;
  }

  if ("reason" in details && details.reason === terminalSlowDisplayReason) {
    return "screen";
  }
}

interface TerminalReconnectionOptions {
  deviceId: string;
  state(): DisplayState;
  visible(): boolean;
  restore(history: "retained" | "screen"): void;
  disconnect(): void;
}

export class TerminalReconnection {
  private eligible = true;
  private receivedAfterError = false;
  private reopening = false;
  private unobserve: () => void;

  constructor(
    private connection: Pick<BrowserConnection, "snapshot" | "probe" | "observeTerminal">,
    private options: TerminalReconnectionOptions,
  ) {
    this.unobserve = connection.observeTerminal({
      inbound: (frame) => {
        if (frame.pong && this.options.state().status === "ready") {
          this.eligible = true;
        }

        this.receivedAfterError = true;
        this.restoreWhenReady(frame.snapshot);
      },
      disconnected: () => {
        this.eligible = true;
        this.receivedAfterError = false;
      },
      disconnect: () => this.options.disconnect(),
    });
  }

  probeAfterError(): void {
    if (this.options.state().status !== "error") {
      return;
    }

    this.receivedAfterError = false;
    this.connection.probe();
  }

  recordingRestored(): void {
    this.eligible = true;
    this.receivedAfterError = true;
  }

  reopen(): void {
    this.eligible = true;
    this.reopening = this.options.state().status !== "ended";
    if (this.options.state().status === "error") {
      this.probeAfterError();
    }

    this.restoreWhenReady();
  }

  restoreWhenReady(snapshot: BrowserConnectionSnapshot = this.connection.snapshot()): void {
    if (snapshot.status !== "connected") {
      return;
    }

    const device = snapshot.devices?.find((item) => item.id === this.options.deviceId);

    if (!deviceDisplayState(device, snapshot.status).operable) {
      // An attempt made before the device went offline must not consume its recovery.
      this.eligible = true;

      return;
    }

    if (!this.eligible || !this.options.visible() || document.visibilityState !== "visible") {
      return;
    }

    if (!this.reopening && !this.receivedAfterError) {
      return;
    }

    const state = this.options.state();

    if (state.status === "ended") {
      return;
    }

    const history = this.reopening ? "retained" : automaticHistory(state);

    if (!history) {
      return;
    }

    // Returning to a workspace opens a display. Keep its normal retry
    // available even if the connection drops before the next heartbeat.
    this.eligible = this.reopening;
    this.reopening = false;
    this.options.restore(history);
  }

  dispose(): void {
    this.unobserve();
  }
}
