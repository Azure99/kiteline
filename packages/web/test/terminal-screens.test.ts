import { WorkspaceMemories } from "../src/workspace/memory";
import { afterEach, expect, test, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import type { Device } from "@kiteline/shared/protocol";
import type { TerminalDisplay, DisplayState, ProgramCopyRequest } from "../src/terminal/display";
import { TerminalScreens, type TerminalScreenSnapshot } from "../src/terminal/screens";
import { BrowserConnection } from "../src/lib/browser-connection";
import { FakeSocket } from "./connection-transport";
import { ApiError } from "../src/lib/api";

type DisplayOptions = ConstructorParameters<typeof TerminalDisplay>[0];

interface ControlledDisplay {
  options: DisplayOptions;
  state: DisplayState;
  terminal?: Terminal;
  acceptsInput: boolean;
  change(state: DisplayState): void;
  focus(): void;
  disconnect(): void;
  disconnectAndRetainScreen(): Promise<void>;
  dispose(): void;
}

const { displays } = vi.hoisted(() => ({ displays: [] as ControlledDisplay[] }));

vi.mock("../src/terminal/display", () => ({
  TerminalDisplay: class implements ControlledDisplay {
    state: DisplayState = { status: "connecting" };
    terminal = {} as Terminal;
    acceptsInput = false;
    constructor(public options: DisplayOptions) {
      displays.push(this);
    }

    change(state: DisplayState) {
      this.state = state;
      this.acceptsInput = state.status === "ready";
      this.options.events.state(state);
    }

    focus = vi.fn(() => {
      Object.assign(document, { activeElement: this.terminal });
    });

    disconnect() {
      this.change({ status: "error", notice: "connectionLost" });
    }

    disconnectAndRetainScreen = vi.fn(async () => {
      this.acceptsInput = false;
      if (this.state.status !== "ended") {
        this.disconnect();
      }
    });

    retainScreen() {}
    dispose = vi.fn();
  },
}));

const owners: TerminalScreens[] = [];
const connections: BrowserConnection[] = [];

afterEach(() => {
  for (const owner of owners.splice(0)) {
    owner.dispose();
  }

  for (const connection of connections.splice(0)) {
    connection.dispose();
  }

  displays.length = 0;
  vi.unstubAllGlobals();
});

async function createScreens(): Promise<{
  screens: TerminalScreens;
  snapshot: () => TerminalScreenSnapshot;
  current: ControlledDisplay;
  socket: FakeSocket;
  connection: BrowserConnection;
  inbound: (pong: boolean) => void;
}> {
  vi.stubGlobal("document", {
    activeElement: undefined,
    visibilityState: "visible",
    createElement: () => {
      const host = {
        style: {},
        append() {},
        remove() {},
        contains: (element: unknown) =>
          element !== undefined &&
          element === displays.find((display) => display.options.host === host)?.terminal,
      };

      return host;
    },
  });

  const socket = new FakeSocket();
  const devices: Device[] = [{ id: "d", name: "Device", status: "online", lastSeenAt: null }];

  const connection = new BrowserConnection({
    devices: async () => ({ devices }),
    socket: () => socket.transport,
    compatible: () => true,
    visible: () => true,
    message: () => {},
    opened: () => {},
  });

  connections.push(connection);
  connection.start();
  await Promise.resolve();
  socket.open();

  const inbound = (pong: boolean) =>
    socket.receive(JSON.stringify({ type: pong ? "pong" : "notices.reset" }));

  const snapshots: TerminalScreenSnapshot[] = [];

  const screens = new TerminalScreens(
    { append() {} } as unknown as HTMLElement,
    { deviceId: "d", workspaceId: "w", sessionId: "s" },
    (snapshot) => snapshots.push(snapshot),
    connection,
  );

  owners.push(screens);
  displays[0]!.change({ status: "ready" });

  return {
    screens,
    snapshot: () => snapshots.at(-1)!,
    current: displays[0]!,
    socket,
    connection,
    inbound,
  };
}

function request(display: ControlledDisplay, text = "program text"): ProgramCopyRequest {
  const value = { text };

  display.options.events.copyRequest!(value);

  return value;
}

test("a current screen publishes unavailable input before its ready status ends", async () => {
  const { screens, snapshot, current } = await createScreens();
  const ready = snapshot();

  expect(ready.inputAvailable).toBe(true);
  expect(screens.inputDisplay).toBe(current);

  current.acceptsInput = false;
  current.options.events.inputChanged!();
  expect(snapshot()).not.toBe(ready);
  expect(snapshot().state.status).toBe("ready");
  expect(snapshot().inputAvailable).toBe(false);
  expect(screens.inputDisplay).toBeUndefined();
  expect(screens.display).toBe(current);
  expect(screens.inputDisplayFor(current.terminal)).toBeUndefined();
});

test("input must belong to the terminal from the rendered snapshot", async () => {
  const { screens, current } = await createScreens();

  expect(screens.inputDisplayFor(current.terminal)).toBe(current);
  expect(screens.inputDisplayFor(undefined)).toBeUndefined();
  expect(screens.inputDisplayFor({} as Terminal)).toBeUndefined();

  screens.restore("retained");
  const candidate = displays[1]!;

  expect(screens.inputDisplayFor(current.terminal)).toBeUndefined();
  expect(screens.inputDisplayFor(candidate.terminal)).toBeUndefined();
  candidate.change({ status: "ready" });
  expect(screens.inputDisplayFor(current.terminal)).toBeUndefined();
  expect(screens.inputDisplayFor(candidate.terminal)).toBe(candidate);
});

for (const status of ["ended", "error"] as const) {
  test(`a copy received before ${status} remains usable and never writes automatically`, async () => {
    const clipboard = vi.fn().mockResolvedValue(undefined);

    vi.stubGlobal("navigator", { clipboard: { writeText: clipboard } });
    const { screens, snapshot, current } = await createScreens();
    const value = request(current);

    current.change({ status });
    expect(snapshot().programCopy?.request).toBe(value);
    expect(clipboard).not.toHaveBeenCalled();
    await screens.copyProgramText(value);
    expect(clipboard).toHaveBeenCalledExactlyOnceWith("program text");
    expect(snapshot().programCopy).toBeUndefined();
  });
}

for (const closeDuringRecovery of [false, true]) {
  test(`recovery retains the old request and permits closing ${closeDuringRecovery ? "while waiting" : "after failure"}`, async () => {
    const { screens, snapshot, current } = await createScreens();
    const old = request(current, "retained");

    screens.restore("retained");
    const candidate = displays[1]!;

    expect(snapshot().inputAvailable).toBe(false);
    expect(screens.inputDisplay).toBeUndefined();
    expect(current.acceptsInput).toBe(true);
    expect(candidate.acceptsInput).toBe(false);
    request(current, "suspended output");
    request(candidate, "hidden output");
    expect(snapshot().programCopy?.request).toBe(old);
    if (closeDuringRecovery) {
      screens.clearProgramCopy(old);
    }

    candidate.change({ status: "error", error: new Error("Restore failed") });
    expect(snapshot().inputAvailable).toBe(false);
    expect(snapshot().programCopy?.request).toBe(closeDuringRecovery ? undefined : old);
    if (!closeDuringRecovery) {
      screens.clearProgramCopy(old);
    }

    expect(snapshot().programCopy).toBeUndefined();
  });
}

test("a promoted screen starts without the previous screen's request", async () => {
  const { screens, snapshot, current } = await createScreens();

  request(current);
  screens.restore("screen");
  const candidate = displays[1]!;

  candidate.acceptsInput = true;
  expect(screens.inputDisplay).toBeUndefined();
  expect(snapshot().inputAvailable).toBe(false);
  candidate.change({ status: "ready" });
  expect(snapshot().inputAvailable).toBe(true);
  expect(screens.inputDisplay).toBe(candidate);
  expect(snapshot().programCopy).toBeUndefined();
  const next = request(displays[1]!, "new source");

  expect(snapshot().programCopy?.request).toBe(next);
});

for (const result of ["success", "failure"] as const) {
  for (const change of ["new request", "close", "screen replacement"] as const) {
    test(`a late copy ${result} does not overwrite ${change}`, async () => {
      let settle!: () => void;

      const pending = new Promise<void>((resolve, reject) => {
        settle = result === "success" ? resolve : () => reject(new Error("Clipboard denied"));
      });

      const clipboard = vi.fn().mockReturnValue(pending);

      vi.stubGlobal("navigator", { clipboard: { writeText: clipboard } });
      const { screens, snapshot, current } = await createScreens();
      const first = request(current, "A");
      const copying = screens.copyProgramText(first);

      if (change === "new request") {
        request(current, "B");
      } else if (change === "close") {
        screens.clearProgramCopy(first);
      } else {
        screens.restore("retained");
        displays[1]!.change({ status: "ready" });
        request(displays[1]!, "B");
      }

      const before = snapshot().programCopy;

      settle();
      await copying;
      expect(snapshot().programCopy).toBe(before);
      expect(clipboard).toHaveBeenCalledExactlyOnceWith("A");
    });
  }
}

test("a failed copy keeps the exact text and error for another explicit attempt", async () => {
  const failure = new Error("Clipboard denied");
  const clipboard = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(undefined);

  vi.stubGlobal("navigator", { clipboard: { writeText: clipboard } });
  const { screens, snapshot, current } = await createScreens();
  const value = request(current, "\ufeff中文🙂\r\n");

  await screens.copyProgramText(value);
  expect(snapshot().programCopy).toEqual({ request: value, failure: { error: failure } });
  expect(clipboard).toHaveBeenCalledTimes(1);
  await screens.copyProgramText(value);
  expect(clipboard).toHaveBeenLastCalledWith("\ufeff中文🙂\r\n");
  expect(snapshot().programCopy).toBeUndefined();
});

test("automatic recovery retains the old screen, waits while hidden, and falls back on candidate failure", async () => {
  const { screens, current, snapshot, inbound } = await createScreens();

  screens.context({ visible: false });
  current.change({ status: "error", notice: "connectionLost" });
  inbound(false);
  expect(displays).toHaveLength(1);
  screens.context({ visible: true });
  expect(displays).toHaveLength(2);
  expect(screens.display).toBe(current);
  expect(snapshot().state.status).toBe("connecting");
  const candidate = displays[1]!;

  expect(candidate.options.history).toBe("retained");
  candidate.change({ status: "error", error: new ApiError("offline", "offline") });
  expect(snapshot().state.status).toBe("error");
  inbound(true);
  expect(displays).toHaveLength(2);
  expect(screens.display).toBe(current);
});

test.each([false, true])(
  "automatic recovery keeps focus unless it moved (moved=%s)",
  async (moved) => {
    const { screens, current, inbound } = await createScreens();

    screens.context({ visible: true });
    Object.assign(document, { activeElement: current.terminal });
    current.change({ status: "error", notice: "connectionLost" });
    inbound(false);
    const candidate = displays[1]!;

    if (moved) {
      Object.assign(document, { activeElement: {} });
    }

    candidate.change({ status: "ready" });
    expect(candidate.focus).toHaveBeenCalledTimes(moved ? 0 : 1);
    expect(screens.inputDisplay).toBe(candidate);
  },
);

test("recovery transfers focus acquired on the old screen while waiting", async () => {
  const { screens, current, inbound } = await createScreens();

  screens.context({ visible: true });
  current.change({ status: "error", notice: "connectionLost" });
  inbound(false);
  const candidate = displays[1]!;

  Object.assign(document, { activeElement: current.terminal });
  candidate.change({ status: "ready" });
  expect(candidate.focus).toHaveBeenCalledOnce();
});

test("an offline event snapshot prevents recovery before React renders it", async () => {
  const { screens, current, socket, connection } = await createScreens();

  screens.context({ visible: true });
  try {
    current.change({ status: "error", notice: "connectionLost" });

    socket.receive(
      JSON.stringify({ type: "devices.changed", devices: [{ id: "d", status: "offline" }] }),
    );

    expect(displays).toHaveLength(1);

    socket.receive(
      JSON.stringify({ type: "devices.changed", devices: [{ id: "d", status: "online" }] }),
    );

    expect(displays).toHaveLength(2);
  } finally {
    connection.dispose();
  }
});

test("a late manual retry cannot replace an automatic candidate", async () => {
  const { screens, current, snapshot, inbound } = await createScreens();

  screens.context({ visible: true });
  current.change({ status: "error", notice: "connectionLost" });
  let finishPreflight!: () => void;

  const preflight = new Promise<void>((resolve) => {
    finishPreflight = resolve;
  });

  const manual = preflight.then(() => screens.restore("screen"));

  inbound(false);
  const candidate = displays[1]!;

  expect(candidate.options.history).toBe("retained");
  finishPreflight();
  await manual;
  expect(displays).toHaveLength(2);
  expect(screens.connecting).toBe(true);
  expect(screens.inputDisplay).toBeUndefined();
  candidate.change({ status: "ready" });
  expect(snapshot().inputAvailable).toBe(true);
  expect(screens.inputDisplay).toBe(candidate);
  expect(screens.connecting).toBe(false);
});

test("an explicit retry remains available after the automatic candidate fails", async () => {
  const { screens, current, inbound } = await createScreens();

  screens.context({ visible: true });
  current.change({ status: "error", notice: "connectionLost" });
  inbound(false);
  displays[1]!.change({ status: "error", notice: "connectionLost" });
  screens.restore("screen");
  expect(displays).toHaveLength(3);
  expect(displays[2]!.options.history).toBe("screen");
  displays[2]!.change({ status: "ready" });
  expect(screens.inputDisplay).toBe(displays[2]);
});

test("leaving disconnects the current screen and returning restores into a separate candidate", async () => {
  const { screens, current, snapshot, inbound } = await createScreens();
  const old = snapshot();

  screens.detach();
  expect(current.disconnectAndRetainScreen).toHaveBeenCalledOnce();
  expect(screens.inputDisplay).toBeUndefined();
  inbound(true);
  expect(snapshot()).toBe(old);
  expect(displays).toHaveLength(1);
  const received: TerminalScreenSnapshot[] = [];
  const host = document.createElement("div");
  const append = vi.spyOn(host, "append");

  screens.attach(host, (next) => received.push(next));
  expect(append).toHaveBeenCalledExactlyOnceWith(current.options.host);
  expect(received.at(-1)?.terminal).toBe(current.terminal);
  expect(received.at(-1)?.state).toEqual({ status: "connecting" });
  expect(displays).toHaveLength(1);
  expect(current.focus).not.toHaveBeenCalled();
  screens.context({ visible: true });
  expect(displays).toHaveLength(2);
  inbound(true);
  expect(displays).toHaveLength(2);
  expect(screens.display).toBe(current);
  displays[1]!.change({ status: "ready" });
  expect(screens.display).toBe(displays[1]);
  expect(current.dispose).toHaveBeenCalledOnce();
  expect(received.every((value) => value.state.status !== "error")).toBe(true);
});

test("returning while the server is disconnected preserves the connection lost feedback", async () => {
  const { screens, current, socket } = await createScreens();

  screens.detach();
  socket.closed();
  const received: TerminalScreenSnapshot[] = [];

  screens.attach(document.createElement("div"), (next) => received.push(next));
  screens.context({ visible: true });
  expect(displays).toHaveLength(1);
  expect(received.at(-1)?.state).toEqual({ status: "error", notice: "connectionLost" });
  expect(received.at(-1)?.terminal).toBe(current.terminal);
  expect(screens.inputDisplay).toBeUndefined();
});

test("leaving during restoration disposes the candidate and ignores its late completion", async () => {
  const { screens, current, inbound } = await createScreens();

  screens.restore("retained");
  const candidate = displays[1]!;

  screens.detach();
  expect(candidate.dispose).toHaveBeenCalledOnce();
  candidate.change({ status: "ready" });
  expect(screens.display).toBe(current);
  expect(screens.inputDisplay).toBeUndefined();
  screens.attach(document.createElement("div"), () => {});
  screens.context({ visible: true });
  inbound(true);
  expect(displays).toHaveLength(3);
  expect(screens.display).toBe(current);
});

test.each([false, true])(
  "returning transfers only the old screen's focus (moved=%s)",
  async (moved) => {
    const { screens, current, inbound } = await createScreens();

    screens.detach();
    screens.attach(document.createElement("div"), () => {});
    screens.context({ visible: true });
    Object.assign(document, { activeElement: current.terminal });
    inbound(true);
    const candidate = displays[1]!;

    if (moved) {
      Object.assign(document, { activeElement: {} });
    }

    candidate.change({ status: "ready" });
    expect(candidate.focus).toHaveBeenCalledTimes(moved ? 0 : 1);
  },
);

test("returning gets a fresh attach attempt after an earlier automatic recovery failed", async () => {
  const { screens, current, inbound } = await createScreens();

  screens.context({ visible: true });
  current.change({ status: "error", notice: "connectionLost" });
  inbound(true);
  displays[1]!.change({ status: "error", notice: "connectionLost" });
  screens.detach();
  screens.attach(document.createElement("div"), () => {});
  screens.context({ visible: true });
  inbound(true);
  expect(displays).toHaveLength(3);
});

test("returning to a confirmed ended screen does not attach it again", async () => {
  const { screens, current, inbound } = await createScreens();

  current.change({ status: "ended", exitCode: 7 });
  screens.detach();
  const received: TerminalScreenSnapshot[] = [];

  screens.attach(document.createElement("div"), (value) => received.push(value));
  screens.context({ visible: true });
  inbound(true);
  expect(displays).toHaveLength(1);
  expect(received.at(-1)?.state).toMatchObject({ status: "ended", exitCode: 7 });
});

test("workspace memory retains screens without an authoritative workspace list and releases deleted targets", async () => {
  const { screens } = await createScreens();
  const memories = new WorkspaceMemories();
  const record = memories.forTarget({ deviceId: "d", workspaceId: "w" });

  record.terminalScreens.set("s", { name: "Shell", screens });
  memories.observeDevices([{ id: "d", name: "Device", status: "offline", lastSeenAt: null }]);
  expect(record.terminalScreens.get("s")?.screens).toBe(screens);
  expect(record.terminalScreens.size).toBe(1);
  expect(screens.display).toBeDefined();

  memories.observeDevices([
    {
      id: "d",
      name: "Device",
      status: "online",
      lastSeenAt: null,
      snapshot: {
        schemaVersion: 1,
        revision: 1,
        workspaces: [],
        shortcuts: [],
        settings: { historyLines: 5000 },
      },
    },
  ]);

  expect(record.terminalScreens.size).toBe(0);
  expect(screens.display).toBeUndefined();
});

test("clearing workspace memory releases all retained terminal displays", async () => {
  const { screens } = await createScreens();
  const memories = new WorkspaceMemories();
  const record = memories.forTarget({ deviceId: "d", workspaceId: "w" });

  record.terminalScreens.set("s", { name: "Shell", screens });
  memories.clear();
  expect(record.terminalScreens.size).toBe(0);
  expect(screens.display).toBeUndefined();
});
