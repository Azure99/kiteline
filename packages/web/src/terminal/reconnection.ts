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

function isRetryableFailure(state: DisplayState): boolean {
  if (isConnectionInterruption(state)) {
    return true;
  }

  if (state.status !== "error" || !(state.error instanceof ApiError)) {
    return false;
  }

  return state.error.code === "recording_unavailable";
}

interface TerminalReconnectionOptions {
  deviceId: string;
  state(): DisplayState;
  visible(): boolean;
  restore(history: "retained"): void;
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

    if (!this.reopening && !isRetryableFailure(state)) {
      return;
    }

    // Returning to a workspace opens a display. Keep its normal retry
    // available even if the connection drops before the next heartbeat.
    this.eligible = this.reopening;
    this.reopening = false;
    this.options.restore("retained");
  }

  dispose(): void {
    this.unobserve();
  }
}
