import { afterEach, expect, test, vi, type Mock } from "vitest";
import { ApiError } from "@kiteline/shared/protocol/client";
import type { BrowserConnection, BrowserConnectionSnapshot } from "../src/lib/browser-connection";
import { TerminalReconnection } from "../src/terminal/reconnection";
import type { DisplayState } from "../src/terminal/display";

afterEach(() => vi.unstubAllGlobals());

function fixture(): {
  connection: {
    snapshot: () => BrowserConnectionSnapshot;
    probe: Mock<() => void>;
    observeTerminal: Mock<
      (observer: Parameters<BrowserConnection["observeTerminal"]>[0]) => () => void
    >;
  };
  observer: Parameters<BrowserConnection["observeTerminal"]>[0];
  closeEvents(): void;
  openEvents(): void;
  restore: Mock<(history: string) => void>;
  recovery: TerminalReconnection;
  change: (next: DisplayState) => void;
  visible(value: boolean): void;
  setDeviceStatus(status: "online" | "offline"): void;
} {
  vi.stubGlobal("document", { visibilityState: "visible" });

  const snapshot: BrowserConnectionSnapshot = {
    status: "connected",
    devices: [{ id: "device", name: "Device", status: "online", lastSeenAt: null }],
  };

  const observeTerminal = vi.fn(
    (_observer: Parameters<BrowserConnection["observeTerminal"]>[0]) => () => {},
  );

  const connection = { snapshot: () => snapshot, probe: vi.fn(), observeTerminal };
  let state: DisplayState = { status: "ready" };
  let visible = true;

  const restore = vi.fn((_history: string) => {
    state = { status: "connecting" };
  });

  const recovery = new TerminalReconnection(connection, {
    deviceId: "device",
    state: () => state,
    visible: () => visible,
    restore,
    disconnect: () => change({ status: "error", notice: "connectionLost" }),
  });

  const observer = observeTerminal.mock.calls[0]![0];

  function change(next: DisplayState): void {
    state = next;
    recovery.probeAfterError();
  }

  return {
    connection,
    observer,
    closeEvents() {
      snapshot.status = "disconnected";
      observer.disconnected();
    },
    openEvents() {
      snapshot.status = "connected";
    },
    restore,
    recovery,
    change,
    visible(value: boolean) {
      visible = value;
      recovery.restoreWhenReady();
    },
    setDeviceStatus(status: "online" | "offline") {
      snapshot.devices = snapshot.devices?.map((device) => ({
        ...device,
        status,
      }));

      recovery.restoreWhenReady();
    },
  };
}

const recoverableFailures: { name: string; state: DisplayState }[] = [
  { name: "transport close", state: { status: "error", notice: "connectionLost" } },
  {
    name: "recorder interruption",
    state: { status: "error", error: new ApiError("recording_unavailable", "inactive") },
  },
  { name: "offline reply", state: { status: "error", error: new ApiError("offline", "offline") } },
];

test.each(recoverableFailures)(
  "$name retries with history only after a later event and while visible and online",
  ({ state }) => {
    const f = fixture();

    f.observer.inbound({ pong: false, snapshot: f.connection.snapshot() });
    f.change(state);
    f.recovery.restoreWhenReady();
    expect(f.restore).not.toHaveBeenCalled();
    f.visible(false);
    f.observer.inbound({ pong: false, snapshot: f.connection.snapshot() });
    expect(f.restore).not.toHaveBeenCalled();
    f.setDeviceStatus("offline");
    f.visible(true);
    expect(f.restore).not.toHaveBeenCalled();
    f.setDeviceStatus("online");
    expect(f.restore).toHaveBeenCalledExactlyOnceWith("retained");
    expect(f.connection.probe).toHaveBeenCalledOnce();
  },
);

test("showing a hidden failed terminal waits for events to reconnect before using its attempt", () => {
  const f = fixture();

  f.visible(false);
  f.change({ status: "error", notice: "connectionLost" });
  f.observer.inbound({ pong: false, snapshot: f.connection.snapshot() });
  f.closeEvents();
  f.visible(true);
  expect(f.restore).not.toHaveBeenCalled();
  f.openEvents();
  f.recovery.restoreWhenReady();
  expect(f.restore).not.toHaveBeenCalled();
  f.observer.inbound({ pong: false, snapshot: f.connection.snapshot() });
  expect(f.restore).toHaveBeenCalledExactlyOnceWith("retained");
});

test("reopening a retained screen restores immediately on an established event connection", () => {
  const f = fixture();

  f.visible(false);
  f.change({ status: "connecting" });
  f.recovery.reopen();
  expect(f.restore).not.toHaveBeenCalled();
  f.visible(true);
  expect(f.restore).toHaveBeenCalledExactlyOnceWith("retained");
});

test("an ended retained screen cannot reopen while waiting for the server", () => {
  const f = fixture();

  f.closeEvents();
  f.change({ status: "connecting" });
  f.recovery.reopen();
  f.change({ status: "ended" });
  f.openEvents();
  f.observer.inbound({ pong: true, snapshot: f.connection.snapshot() });
  expect(f.restore).not.toHaveBeenCalled();
});

test("only the slow display limit retries with the current screen", () => {
  const f = fixture();

  f.change({
    status: "error",
    error: new ApiError("limit_exceeded", "slow", "failed", { reason: "slow_display" }),
  });

  f.observer.inbound({ pong: false, snapshot: f.connection.snapshot() });
  expect(f.restore).toHaveBeenCalledExactlyOnceWith("screen");
});

test.each([
  "not_found",
  "unauthenticated",
  "forbidden",
  "limit_exceeded",
  "timeout",
  "busy",
  "io_error",
])("%s and ended never retry", (code) => {
  const f = fixture();

  f.change({ status: "error", error: new ApiError(code, code) });
  f.observer.inbound({ pong: true, snapshot: f.connection.snapshot() });
  expect(f.restore).not.toHaveBeenCalled();
  f.change({ status: "ended" });
  f.observer.inbound({ pong: true, snapshot: f.connection.snapshot() });
  expect(f.restore).not.toHaveBeenCalled();
});

test("failed automatic attempts including silent death fall back until ready then a new pong", () => {
  const f = fixture();
  const failure: DisplayState = { status: "error", notice: "connectionLost" };

  f.change(failure);
  f.observer.inbound({ pong: true, snapshot: f.connection.snapshot() });
  expect(f.restore).toHaveBeenCalledTimes(1);
  f.observer.disconnect();
  f.observer.inbound({ pong: true, snapshot: f.connection.snapshot() });
  f.visible(false);
  f.visible(true);
  expect(f.restore).toHaveBeenCalledTimes(1);
  f.change({ status: "ready" });
  f.observer.inbound({ pong: false, snapshot: f.connection.snapshot() });
  f.change(failure);
  f.observer.inbound({ pong: true, snapshot: f.connection.snapshot() });
  expect(f.restore).toHaveBeenCalledTimes(1);
  f.change({ status: "ready" });
  f.observer.inbound({ pong: true, snapshot: f.connection.snapshot() });
  f.change(failure);
  f.observer.inbound({ pong: false, snapshot: f.connection.snapshot() });
  expect(f.restore).toHaveBeenCalledTimes(2);
});

test.each(["event stream", "device"])(
  "a second %s outage restores one retry before the next heartbeat",
  (outage: string): void => {
    const terminal = fixture();

    const inbound = (): void =>
      terminal.observer.inbound({ pong: false, snapshot: terminal.connection.snapshot() });

    const lost: DisplayState = { status: "error", notice: "connectionLost" };

    terminal.change(lost);
    inbound();
    expect(terminal.restore).toHaveBeenCalledOnce();

    terminal.change({ status: "ready" });
    terminal.change(lost);
    if (outage === "event stream") {
      terminal.closeEvents();
      terminal.openEvents();
    } else {
      terminal.setDeviceStatus("offline");
      inbound();
    }

    expect(terminal.restore).toHaveBeenCalledOnce();
    terminal.setDeviceStatus("online");
    inbound();
    expect(terminal.restore).toHaveBeenCalledTimes(2);

    terminal.change(lost);
    inbound();
    expect(terminal.restore).toHaveBeenCalledTimes(2);
  },
);
