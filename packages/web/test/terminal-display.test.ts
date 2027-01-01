import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from "vitest";

vi.hoisted(() => {
  // `useMobile()` reads the layout query when its module loads.
  globalThis.matchMedia = () => ({ matches: true }) as MediaQueryList;
});

import { Terminal } from "@xterm/xterm";
import { FitAddon, type ITerminalDimensions } from "@xterm/addon-fit";
import { TerminalLayoutFit } from "../src/terminal/layout-fit";
import * as pointer from "../src/lib/use-can-hover";
import * as viewport from "../src/lib/viewport";
import { record } from "@kiteline/shared/protocol";
import { terminalOutputCost } from "@kiteline/shared/protocol/ipc";
import {
  TerminalDisplay,
  type DisplayState,
  type ProgramCopyRequest,
} from "../src/terminal/display";

// Keep the real xterm parser and output queue; these collaborators only render or track DOM input.
vi.mock("../src/terminal/auxiliary-input", () => ({
  AuxiliaryInput: class {
    forward(text: string) {
      return text;
    }

    release() {}
    dispose() {}
  },
}));

vi.mock("../src/terminal/keyboard-viewport", () => ({
  KeyboardViewport: class {
    isReading() {
      return false;
    }

    followInput() {}
    update() {}
    dispose() {}
  },
}));

vi.mock("../src/terminal/keyboard-input", () => ({
  terminalKeyboard: () => ({ activate() {}, dispose() {} }),
}));

vi.mock("../src/terminal/clipped-screen", () => ({ retainReadonlyViewport: () => () => {} }));

beforeEach(() => {
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), { hidden: false, documentElement: {} }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("a disposed display cancels a ready channel returned after response consumption", async () => {
  vi.stubGlobal("window", new EventTarget());

  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );

  vi.stubGlobal("location", { href: "http://localhost/", protocol: "http:" });
  const socket = vi.fn();

  vi.stubGlobal("WebSocket", socket);
  let consumed!: () => void;

  const responseConsumed = new Promise<void>((resolve) => {
    consumed = resolve;
  });

  let returnReady!: () => void;

  const release = new Promise<void>((resolve) => {
    returnReady = resolve;
  });

  const channelId = "late/目录?%";
  const response = Response.json({ channelId, meta: { terminalInputBytes: 4096 } });
  const json = response.json.bind(response);

  vi.spyOn(response, "json").mockImplementation(async () => {
    const ready = await json();

    // Hold the parsed result at the consumption boundary, after fetch/body have completed.
    consumed();
    await release;

    return ready;
  });

  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, options) => {
    if (options?.method === "DELETE") {
      throw new TypeError("Cancellation response was lost");
    }

    return response;
  });

  const states: DisplayState[] = [];
  const element = Object.assign(new EventTarget(), { replaceChildren() {} });

  const display = new TerminalDisplay({
    host: element as unknown as HTMLElement,
    target: { deviceId: "d", workspaceId: "w", sessionId: "s" },
    events: { state: (state) => states.push(state) },
  });

  try {
    await responseConsumed;
    display.dispose();
    returnReady();

    await vi.waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining(`/api/channels/${encodeURIComponent(channelId)}?`),
        expect.objectContaining({ method: "DELETE" }),
      ),
    );

    expect(socket).not.toHaveBeenCalled();
    expect(states).toEqual([]);
    expect(fetch.mock.calls.filter(([, options]) => options?.method === "DELETE")).toHaveLength(1);
  } finally {
    returnReady();
    display.dispose();
  }
});

async function connectedDisplay(): Promise<{
  host: EventTarget & { getBoundingClientRect(): { width: number; height: number } };
  display: TerminalDisplay;
  socket: {
    readyState: number;
    bufferedAmount: number;
    onmessage?: (event: MessageEvent) => void;
    onclose?: () => void;
    onerror?: () => void;
    sent: (string | Uint8Array)[];
    send(value: string | Uint8Array): void;
    close(): void;
    frame(value: object): void;
    output(text: string): void;
  };
  requests: ProgramCopyRequest[];
  clipboard: Mock<(text: string) => void>;
  states: DisplayState[];
  inputAvailability: boolean[];
  begin: (snapshot: string, snapshotBytes?: number) => void;
  resizeHost(area: { width: number; height: number }): void;
}> {
  vi.stubGlobal("window", new EventTarget());
  let notifyResize: () => void;

  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        notifyResize = callback;
      }

      observe() {}
      disconnect() {}
    },
  );

  vi.stubGlobal("location", {
    href: "http://localhost/",
    protocol: "http:",
    origin: "http://localhost",
  });

  vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));
  vi.stubGlobal("localStorage", { getItem: () => null });
  const clipboard = vi.fn();

  vi.stubGlobal("navigator", { clipboard: { writeText: clipboard } });
  vi.spyOn(Terminal.prototype, "open").mockImplementation(() => {});
  const sockets: Socket[] = [];

  class Socket {
    static OPEN = 1;
    readyState = 1;
    bufferedAmount = 0;
    onmessage?: (event: MessageEvent) => void;
    onclose?: () => void;
    onerror?: () => void;
    sent: (string | Uint8Array)[] = [];
    constructor() {
      sockets.push(this);
    }

    send(value: string | Uint8Array) {
      this.sent.push(value);
    }

    close() {
      this.readyState = 3;
    }

    frame(value: object) {
      this.onmessage?.({ data: JSON.stringify(value) } as MessageEvent);
    }

    output(text: string) {
      this.onmessage?.({ data: new TextEncoder().encode(text).buffer } as MessageEvent);
    }
  }

  vi.stubGlobal("WebSocket", Socket);

  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, options) =>
    options?.method === "DELETE"
      ? new Response(null, { status: 204 })
      : Response.json({ channelId: "display", meta: { terminalInputBytes: 4096 } }),
  );

  const requests: ProgramCopyRequest[] = [];
  const states: DisplayState[] = [];
  const inputAvailability: boolean[] = [];
  let area = { width: 200, height: 80 };

  const host = Object.assign(new EventTarget(), {
    replaceChildren() {},
    classList: { contains: () => false },
    getBoundingClientRect: () => area,
  });

  const display = new TerminalDisplay({
    host: host as unknown as HTMLElement,
    target: { deviceId: "d", workspaceId: "w", sessionId: "s" },
    events: {
      state: (state) => {
        states.push(state);
      },
      inputChanged: () => inputAvailability.push(display.acceptsInput),
      copyRequest: (request) => requests.push(request),
    },
  });

  await vi.waitFor(() => expect(sockets).toHaveLength(1));
  const socket = sockets[0]!;

  function begin(snapshot: string, snapshotBytes = new TextEncoder().encode(snapshot).length) {
    socket.frame({
      type: "restore.begin",
      cols: 20,
      rows: 4,
      historyLines: 100,
      snapshotBytes,
    });

    if (snapshot) {
      socket.output(snapshot);
    }
  }

  function resizeHost(next: typeof area): void {
    area = next;
    notifyResize();
  }

  return {
    host,
    display,
    socket,
    requests,
    clipboard,
    states,
    inputAvailability,
    begin,
    resizeHost,
  };
}

test("only nonempty snapshot data renews the initial restore deadline", async (): Promise<void> => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

  try {
    const { display, socket, begin } = await connectedDisplay();
    const restoreTimeoutMs: number = 30_000;
    const halfTimeoutMs: number = restoreTimeoutMs / 2;
    const snapshotBytes: number = 2;

    try {
      begin("", snapshotBytes);
      await vi.advanceTimersByTimeAsync(halfTimeoutMs);
      socket.output("a");
      await vi.advanceTimersByTimeAsync(halfTimeoutMs);
      expect(display.state.status).toBe("connecting");
      socket.output("");
      await vi.advanceTimersByTimeAsync(halfTimeoutMs);
      expect(display.state).toMatchObject({ status: "error", notice: "connectionLost" });
    } finally {
      display.dispose();
    }
  } finally {
    vi.useRealTimers();
  }
});

function oscCopy(text: string) {
  return `\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`;
}

test("leaving stops new output and retains one readable screen after pending parsing", async () => {
  const { display, socket, begin } = await connectedDisplay();
  let resume!: (handled: boolean) => void;

  const paused = new Promise<boolean>((resolve) => {
    resume = resolve;
  });

  try {
    begin("old0\r\nold1\r\nold2\r\nold3\r\nlast\r\n\x1b[31m中文🙂\x1b[0m");
    socket.frame({ type: "ready" });
    await vi.waitFor(() => expect(display.state.status).toBe("ready"));
    const terminal = display.terminal!;

    expect(terminal.buffer.active.baseY).toBeGreaterThan(0);
    const pause = vi.fn(() => paused);

    terminal.parser.registerOscHandler(7502, pause);
    socket.output("\x1b]7502;pause\x07 kept");
    await vi.waitFor(() => expect(pause).toHaveBeenCalledOnce());
    const retained = display.disconnectAndRetainScreen();

    expect(socket.readyState).toBe(3);
    expect(display.acceptsInput).toBe(false);
    socket.output("\r\nnot received");
    resume(true);
    await retained;
    expect([terminal.cols, terminal.rows]).toEqual([20, 4]);
    expect(terminal.options.disableStdin).toBe(true);
    expect(terminal.options.scrollback).toBe(0);
    expect(terminal.buffer.active.length).toBe(4);
    expect(terminal.buffer.active.baseY).toBe(0);
    const line = terminal.buffer.active.getLine(3)!;

    expect(line.translateToString(true)).toBe("中文🙂 kept");
    expect(line.getCell(0)?.getWidth()).toBe(2);
    expect(line.getCell(4)?.getWidth()).toBe(2);
    expect(line.getCell(0)?.getFgColor()).toBe(1);
    expect(display.state).toMatchObject({ status: "error", notice: "connectionLost" });
  } finally {
    resume(true);
    display.dispose();
  }
});

test("disposing while a retained screen finishes parsing prevents later buffer work", async () => {
  const { display, socket, begin } = await connectedDisplay();

  begin("kept");
  socket.frame({ type: "ready" });
  await vi.waitFor(() => expect(display.state.status).toBe("ready"));
  const retained = display.disconnectAndRetainScreen();

  display.dispose();
  await expect(retained).resolves.toBeUndefined();
});

test("a restoration boundary received just before leaving still becomes read-only", async () => {
  const { display, begin } = await connectedDisplay();

  try {
    begin("screen\x1b[?1000h");
    expect(display.terminal).toBeUndefined();
    await display.disconnectAndRetainScreen();
    expect(display.terminal!.options.disableStdin).toBe(true);
    expect(display.terminal!.options.scrollback).toBe(0);
    expect(display.terminal!.modes.mouseTrackingMode).toBe("none");
    expect(display.terminal!.buffer.active.getLine(0)?.translateToString(true)).toBe("screen");
  } finally {
    display.dispose();
  }
});

test("a transport error preserves valid resize and text already received", async () => {
  const { display, socket, inputAvailability, begin } = await connectedDisplay();
  let resume!: (handled: boolean) => void;

  const paused = new Promise<boolean>((resolve) => {
    resume = resolve;
  });

  try {
    begin("");
    socket.frame({ type: "ready" });
    await vi.waitFor(() => expect(display.state.status).toBe("ready"));
    const terminal = display.terminal!;

    expect(terminal.options.disableStdin).toBe(true);
    expect(display.acceptsInput).toBe(true);
    const pause = vi.fn(() => paused);

    terminal.parser.registerOscHandler(7502, pause);
    terminal.options.disableStdin = false;
    socket.output("\x1b]7502;pause\x07A");
    await vi.waitFor(() => expect(pause).toHaveBeenCalledOnce());
    socket.frame({ type: "resize", cols: 10, rows: 3 });
    socket.output("\r\nB");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect([terminal.cols, terminal.rows]).toEqual([20, 4]);
    const sentBeforeFailure = socket.sent.slice();

    socket.close();
    socket.onerror!();
    socket.onclose!();
    expect(terminal.options.disableStdin).toBe(true);
    expect(display.acceptsInput).toBe(false);
    expect(display.state.status).toBe("ready");
    expect(inputAvailability.at(-1)).toBe(false);
    socket.frame({ type: "resize", cols: 30, rows: 5 });
    socket.output("late");
    resume(true);

    await vi.waitFor(() => {
      expect({
        size: [terminal.cols, terminal.rows],
        first: terminal.buffer.active.getLine(0)?.translateToString(true),
        second: terminal.buffer.active.getLine(1)?.translateToString(true),
        error: display.state.error,
        notice: display.state.notice,
        status: display.state.status,
      }).toEqual({
        size: [10, 3],
        first: "A",
        second: "B",
        error: undefined,
        notice: "connectionLost",
        status: "error",
      });
    });

    expect(socket.sent).toEqual(sentBeforeFailure);
  } finally {
    resume(true);
    display.dispose();
  }
});

for (const failure of ["snapshot length mismatch", "write exception"] as const) {
  for (const following of [
    "ready",
    "ended",
    "socket close",
    "socket error",
    "binary output",
  ] as const) {
    test(`a restore ${failure} survives queued ${following} without granting invalid credit`, async () => {
      const { display, socket, states, begin } = await connectedDisplay();
      let resume!: (handled: boolean) => void;

      const paused = new Promise<boolean>((resolve) => {
        resume = resolve;
      });

      try {
        const first = "\x1b]7502;pause\x07parsed";

        begin("", first.length + 1);
        await vi.waitFor(() => expect(display.terminal).toBeDefined());
        const terminal = display.terminal!;
        const pause = vi.fn(() => paused);

        terminal.parser.registerOscHandler(7502, pause);
        socket.output(first);
        await vi.waitFor(() => expect(pause).toHaveBeenCalledOnce());
        expect(socket.sent).toHaveLength(1);
        const beginAck = socket.sent[0] as string;
        const initialConsumed = JSON.parse(beginAck).bytes as number;
        const writeFailure = new Error("write failed");

        if (failure === "write exception") {
          vi.spyOn(terminal, "write").mockImplementationOnce(() => {
            throw writeFailure;
          });
        }

        socket.output(failure === "snapshot length mismatch" ? "xx" : "x");
        if (following === "socket error") {
          socket.output("x");
          socket.frame({ type: "resize", cols: 10, rows: 3 });
          socket.close();
          socket.onerror!();
          socket.onclose!();
        } else if (following === "socket close") {
          socket.close();
          socket.onclose?.();
        } else if (following === "binary output") {
          socket.output("x");
        } else {
          socket.frame({ type: following, exitCode: 0 });
        }

        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(display.state.status).toBe("connecting");
        expect(socket.sent).toEqual([beginAck]);

        resume(true);
        await vi.waitFor(() => expect(states.some((state) => state.status === "error")).toBe(true));
        await new Promise<void>((resolve) => setImmediate(resolve));
        // Drain any later block submitted to the real parser after the failed submission.
        await new Promise<void>((resolve) => terminal.write("", resolve));
        expect(display.state.status).toBe("error");

        expect(display.state.error).toEqual(
          failure === "snapshot length mismatch"
            ? new Error("Terminal snapshot length mismatch")
            : writeFailure,
        );

        expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe("parsed");
        expect([terminal.cols, terminal.rows]).toEqual([20, 4]);

        expect(socket.sent.map((value) => JSON.parse(value as string))).toEqual([
          { type: "consumed", bytes: initialConsumed },
          ...(following === "socket close" || following === "socket error"
            ? []
            : [{ type: "consumed", bytes: initialConsumed + terminalOutputCost(first.length) }]),
        ]);

        expect(states.some((state) => state.status === "ready")).toBe(false);
        expect(states.some((state) => state.status === "ended")).toBe(false);
        expect(terminal.options.disableStdin).toBe(true);
      } finally {
        resume(true);
        display.dispose();
      }
    });
  }
}

for (const terminalFrame of ["ended", "error"] as const) {
  test(`an OPEN socket stops keyboard and paste on ${terminalFrame} while accepted output drains`, async () => {
    const { display, socket, requests, inputAvailability, begin } = await connectedDisplay();
    let resume!: (handled: boolean) => void;

    const paused = new Promise<boolean>((resolve) => {
      resume = resolve;
    });

    try {
      begin("");
      socket.frame({ type: "ready" });
      await vi.waitFor(() => expect(display.state.status).toBe("ready"));
      const terminal = display.terminal!;

      vi.spyOn(FitAddon.prototype, "proposeDimensions").mockReturnValue({ cols: 20, rows: 4 });
      display.syncViewportAndInput();
      const beforeInput = socket.sent.length;

      terminal.input("keyboard before", true);
      display.paste("paste before");

      expect(socket.sent.slice(beforeInput)).toEqual([
        new TextEncoder().encode("keyboard before"),
        JSON.stringify({ type: "paste", text: "paste before" }),
      ]);

      const pause = vi.fn(() => paused);

      terminal.parser.registerOscHandler(7502, pause);
      socket.output("\x1b]7502;pause\x07" + oscCopy("accepted live copy") + "A");
      await vi.waitFor(() => expect(pause).toHaveBeenCalledOnce());
      socket.frame({ type: "resize", cols: 10, rows: 3 });
      socket.output("\r\nB");
      const beforeStop = socket.sent.slice();

      socket.frame({
        type: terminalFrame,
        exitCode: 7,
        code: "recording_unavailable",
        message: "Remote recorder failed",
      });

      expect(socket.readyState).toBe(WebSocket.OPEN);
      expect(display.acceptsInput).toBe(false);
      expect(inputAvailability.at(-1)).toBe(false);
      expect(display.state.status).toBe("ready");
      display.syncViewportAndInput();
      expect(terminal.options.disableStdin).toBe(true);
      terminal.input("keyboard after", true);
      display.paste("paste after");
      expect(socket.sent).toEqual(beforeStop);
      socket.output("late");

      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(display.state.status).toBe("ready");
      expect([terminal.cols, terminal.rows]).toEqual([20, 4]);
      resume(true);
      await vi.waitFor(() => expect(display.state.status).toBe(terminalFrame));
      expect([terminal.cols, terminal.rows]).toEqual([10, 3]);
      expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe("A");
      expect(terminal.buffer.active.getLine(1)?.translateToString(true)).toBe("B");
      expect(requests).toEqual([{ text: "accepted live copy" }]);
      if (terminalFrame === "ended") {
        expect(display.state.exitCode).toBe(7);
      } else {
        expect(display.state.error).toMatchObject({ message: "Remote recorder failed" });
      }
    } finally {
      resume(true);
      display.dispose();
    }
  });

  test(`a received ${terminalFrame} keeps its result after transport error and close`, async () => {
    const { display, socket, begin } = await connectedDisplay();

    try {
      begin("");
      socket.frame({ type: "ready" });
      await vi.waitFor(() => expect(display.state.status).toBe("ready"));

      socket.frame({
        type: terminalFrame,
        exitCode: 7,
        code: "recording_unavailable",
        message: "Remote recorder failed",
      });

      expect(display.acceptsInput).toBe(false);
      expect(display.state.status).toBe("ready");
      socket.close();
      socket.onerror!();
      socket.onclose!();
      await vi.waitFor(() => expect(display.state.status).toBe(terminalFrame));
      expect(display.state.notice).toBeUndefined();
      if (terminalFrame === "ended") {
        expect(display.state.exitCode).toBe(7);
      } else {
        expect(display.state.error).toMatchObject({ message: "Remote recorder failed" });
      }
    } finally {
      display.dispose();
    }
  });
}

for (const boundary of ["resize", "ended", "socket close"] as const) {
  test(`restore ${boundary} waits for all earlier binary blocks`, async () => {
    const { display, socket, states, begin } = await connectedDisplay();
    let resume!: (handled: boolean) => void;

    const paused = new Promise<boolean>((resolve) => {
      resume = resolve;
    });

    try {
      begin("snapshot");
      await vi.waitFor(() => expect(socket.sent).toHaveLength(2));
      const terminal = display.terminal!;
      const pause = vi.fn(() => paused);

      terminal.parser.registerOscHandler(7502, pause);
      const resized = vi.fn(() => terminal.buffer.active.getLine(1)?.translateToString(true));

      terminal.onResize(resized);
      const tail = "\x1b]7502;pause\x07\r\ntail";
      const final = "\r\nfinal";
      const initialConsumed = JSON.parse(socket.sent[1] as string).bytes as number;

      socket.output(tail);
      await vi.waitFor(() => expect(pause).toHaveBeenCalledOnce());
      socket.output(final);
      if (boundary === "resize") {
        socket.frame({ type: "resize", cols: 10, rows: 3 });
        socket.frame({ type: "ready" });
      } else if (boundary === "ended") {
        socket.frame({ type: "ended", exitCode: 0 });
      } else {
        socket.close();
        socket.onclose?.();
      }

      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(display.state.status).toBe("connecting");
      expect(terminal.cols).toBe(20);
      expect(terminal.rows).toBe(4);
      expect(resized).not.toHaveBeenCalled();
      expect(socket.sent).toHaveLength(2);

      resume(true);
      if (boundary === "resize") {
        await vi.waitFor(() => expect(display.state.status).toBe("ready"));
        expect(terminal.cols).toBe(10);
        expect(terminal.rows).toBe(3);
        expect(resized.mock.results.map((result) => result.value)).toEqual(["tail"]);
      } else if (boundary === "ended") {
        await vi.waitFor(() => expect(display.state.status).toBe("ended"));
        expect(display.state.exitCode).toBe(0);
        expect(terminal.options.disableStdin).toBe(true);
        const tailConsumed = initialConsumed + terminalOutputCost(tail.length);
        const finalConsumed = tailConsumed + terminalOutputCost(final.length);

        expect(socket.sent.slice(2).map((value) => JSON.parse(value as string))).toEqual([
          { type: "consumed", bytes: tailConsumed },
          { type: "consumed", bytes: finalConsumed },
          {
            type: "consumed",
            bytes:
              finalConsumed +
              terminalOutputCost(JSON.stringify({ type: "ended", exitCode: 0 }).length),
          },
        ]);
      } else {
        await vi.waitFor(() => expect(display.state.status).toBe("error"));
        expect(display.state.notice).toBe("connectionLost");
        expect(states.some((state) => state.status === "ready")).toBe(false);
        expect(terminal.options.disableStdin).toBe(true);
      }

      expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe("snapshot");
      expect(terminal.buffer.active.getLine(1)?.translateToString(true)).toBe("tail");
      expect(terminal.buffer.active.getLine(2)?.translateToString(true)).toBe("final");
    } finally {
      resume(true);
      display.dispose();
    }
  });
}

for (const transport of ["error", "close"] as const) {
  test(`transport ${transport} drains an already received live copy request`, async () => {
    const { display, socket, requests, clipboard, begin } = await connectedDisplay();
    let resume!: (handled: boolean) => void;

    const paused = new Promise<boolean>((resolve) => {
      resume = resolve;
    });

    try {
      begin(oscCopy("historical"));
      socket.frame({ type: "ready" });
      await vi.waitFor(() => expect(display.state.status).toBe("ready"));
      expect(requests).toEqual([]);
      const terminal = display.terminal!;
      const pause = vi.fn(() => paused);

      terminal.parser.registerOscHandler(7502, pause);
      terminal.options.disableStdin = false;
      socket.output("\x1b]7502;pause\x07" + oscCopy("live") + "Z");
      await vi.waitFor(() => expect(pause).toHaveBeenCalledOnce());
      socket.close();
      if (transport === "error") {
        socket.onerror!();
      }

      socket.onclose!();
      expect(terminal.options.disableStdin).toBe(true);
      expect(display.state.status).toBe("ready");
      socket.output(oscCopy("late"));
      resume(true);

      await vi.waitFor(() => expect(display.state.status).toBe("error"));
      expect(display.state.notice).toBe("connectionLost");
      expect(display.state.error).toBeUndefined();
      expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe("Z");
      expect(requests).toEqual([{ text: "live" }]);
      expect(clipboard).not.toHaveBeenCalled();
    } finally {
      resume(true);
      display.dispose();
    }
  });

  test(`transport ${transport} before ready suppresses restored and unpublished copy requests`, async () => {
    const { display, socket, requests, clipboard, states, begin } = await connectedDisplay();

    try {
      begin(oscCopy("snapshot"));
      socket.output(oscCopy("tail"));
      socket.frame({ type: "ready" });
      socket.output(oscCopy("unpublished live") + "Z");
      socket.close();
      if (transport === "error") {
        socket.onerror!();
      }

      socket.onclose!();

      await vi.waitFor(() => expect(display.state.status).toBe("error"));
      expect(display.terminal!.options.disableStdin).toBe(true);
      expect(display.terminal!.buffer.active.getLine(0)?.translateToString(true)).toBe("Z");
      expect(states.some((state) => state.status === "ready")).toBe(false);
      expect(requests).toEqual([]);
      expect(clipboard).not.toHaveBeenCalled();
    } finally {
      display.dispose();
    }
  });
}

test("a cut during a resize keeps the prompt and its keyboard mode instead of partial history", async (): Promise<void> => {
  const { display, socket, begin } = await connectedDisplay();

  try {
    begin("\x1b[?1hprompt");
    socket.frame({ type: "ready" });
    await vi.waitFor(() => expect(display.acceptsInput).toBe(true));
    socket.frame({ type: "resize", cols: 20, rows: 4 });
    const first = "\x18\x1bchistory";

    begin(first, first.length + "prompt".length);
    socket.close();
    socket.onclose?.();

    await vi.waitFor(() => expect(display.state.status).toBe("error"));
    expect(display.terminal?.modes.applicationCursorKeysMode).toBe(true);
    expect(display.terminal?.buffer.active.getLine(0)?.translateToString(true)).toBe("prompt");
  } finally {
    display.dispose();
  }
});

test("opening a wide terminal reports its width without resizing it until takeover", async (): Promise<void> => {
  const { display, socket, begin } = await connectedDisplay();

  try {
    begin("prompt");
    socket.frame({ type: "ready" });
    await vi.waitFor(() => expect(display.acceptsInput).toBe(true));

    const terminal: Terminal = display.terminal!;
    const fit = { cols: terminal.cols - 1, rows: terminal.rows };
    const before: number = socket.sent.length;

    vi.spyOn(FitAddon.prototype, "proposeDimensions").mockReturnValue(fit);
    display.syncViewportAndInput();
    expect(display.state.clippedColumns).toBe(terminal.cols);
    expect(socket.sent).toHaveLength(before);

    display.takeOver();
    expect(socket.sent.at(-1)).toBe(JSON.stringify({ type: "resize", ...fit }));
    socket.frame({ type: "resize", ...fit });
    await vi.waitFor(() => expect(display.state.clippedColumns).toBeUndefined());
  } finally {
    display.dispose();
  }
});

test("scrolling up holds queued writes until an interrupt resumes the redraw and its tail", async (): Promise<void> => {
  const { display, socket, begin } = await connectedDisplay();

  try {
    begin("reading\r\nnext\r\nmore\r\nlast\r\nprompt");
    socket.frame({ type: "ready" });
    await vi.waitFor(() => expect(display.acceptsInput).toBe(true));
    const terminal: Terminal = display.terminal!;

    vi.spyOn(FitAddon.prototype, "proposeDimensions").mockReturnValue({
      cols: terminal.cols,
      rows: terminal.rows,
    });

    display.syncViewportAndInput();
    const creditBeforeReading: number = socket.sent.length;

    vi.useFakeTimers();
    // A scroll can land between enqueue and parsing, even with just one outstanding write.
    const historyLines: number = terminal.options.scrollback!;

    socket.output("new line\r\n".repeat(historyLines));
    await Promise.resolve();
    terminal.scrollToTop();
    begin("\x18\x1bcnew screen");
    socket.frame({ type: "ready" });
    socket.output(" + tail");
    await vi.runOnlyPendingTimersAsync();
    expect(display.acceptsInput).toBe(true);
    expect(socket.sent).toHaveLength(creditBeforeReading);
    const buffer = terminal.buffer.active;

    expect(buffer.getLine(buffer.viewportY)?.translateToString(true)).toBe("reading");
    const interrupt = "\x03";

    terminal.input(interrupt, true);
    expect(socket.sent.at(-1)).toEqual(new TextEncoder().encode(interrupt));
    await vi.runAllTimersAsync();
    vi.useRealTimers();

    await vi.waitFor(() => {
      const current = terminal.buffer.active;

      expect(current.getLine(current.baseY)?.translateToString(true)).toBe("new screen + tail");
    });
  } finally {
    vi.useRealTimers();
    display.dispose();
  }
});

test("a redraw followed by exit publishes only the final live copy request", async (): Promise<void> => {
  const { display, socket, requests, begin } = await connectedDisplay();

  try {
    begin("prompt");
    socket.frame({ type: "ready" });
    await vi.waitFor(() => expect(display.acceptsInput).toBe(true));
    socket.frame({ type: "resize", cols: 20, rows: 4 });
    begin("\x18\x1bc" + oscCopy("old"));
    socket.frame({ type: "ready" });
    socket.output(oscCopy("live"));
    socket.frame({ type: "ended", exitCode: 0 });

    await vi.waitFor(() => expect(display.state.status).toBe("ended"));
    expect(requests).toEqual([{ text: "live" }]);
    expect(display.acceptsInput).toBe(false);
  } finally {
    display.dispose();
  }
});

test("only live OSC 52 after parsed snapshot and tail creates a local copy request", async () => {
  const { display, socket, requests, clipboard, begin } = await connectedDisplay();

  try {
    const snapshot = oscCopy("saved");

    begin(snapshot);
    const tail = oscCopy("tail");

    socket.output(tail.slice(0, 10));
    socket.output(tail.slice(10));
    socket.frame({ type: "ready" });
    socket.output(oscCopy("\ufeff中文🙂\r\nsecond line"));
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(display.state.status).toBe("ready");
    expect(requests).toEqual([{ text: "\ufeff中文🙂\r\nsecond line" }]);
    expect(clipboard).not.toHaveBeenCalled();
  } finally {
    display.dispose();
  }
});

test("live OSC 52 queries do not reply and invalid base64 or UTF-8 stays local", async () => {
  const { display, socket, requests, clipboard, begin } = await connectedDisplay();

  try {
    begin("");
    socket.frame({ type: "ready" });
    await vi.waitFor(() => expect(display.state.status).toBe("ready"));
    const replies: string[] = [];

    display.terminal!.onData((value) => replies.push(value));
    socket.output("\x1b]52;c;?\x07\x1b]52;missing-separator\x07");
    socket.output("\x1b]52;c;##\x07\x1b]52;c;/w==\x07");
    const live = oscCopy("next");

    socket.output(live.slice(0, 9));
    socket.output(live.slice(9));
    socket.output(oscCopy(""));
    await vi.waitFor(() => expect(requests).toHaveLength(4));

    expect(requests.slice(0, 2)).toEqual([
      { error: expect.any(Error) },
      { error: expect.any(Error) },
    ]);

    expect(requests.slice(2)).toEqual([{ text: "next" }, { text: "" }]);
    expect(display.state.status).toBe("ready");
    expect(replies).toEqual([]);
    expect(clipboard).not.toHaveBeenCalled();
  } finally {
    display.dispose();
  }
});

test("terminal links require Ctrl or Meta and leave local selections alone", async () => {
  const { display, socket, begin } = await connectedDisplay();
  const open = vi.fn();

  Object.assign(window, { open });
  try {
    begin("");
    socket.frame({ type: "ready" });
    await vi.waitFor(() => expect(display.state.status).toBe("ready"));
    const terminal = display.terminal!;

    const activate = (event: MouseEvent, uri: string) =>
      terminal.options.linkHandler!.activate(event, uri, {
        start: { x: 1, y: 1 },
        end: { x: uri.length, y: 1 },
      });

    const click = (ctrlKey = false, metaKey = false) => ({ ctrlKey, metaKey }) as MouseEvent;

    activate(click(), "https://example.com/plain");
    expect(open).not.toHaveBeenCalled();
    activate(click(true), "https://example.com/control");
    activate(click(false, true), "https://example.com/meta");
    activate(click(true), "http://localhost:3000/path?q=1");

    expect(open.mock.calls).toEqual([
      ["https://example.com/control", "_blank", "noopener,noreferrer"],
      ["https://example.com/meta", "_blank", "noopener,noreferrer"],
      ["http://localhost/proxy/d/3000/path?q=1", "_blank", "noopener,noreferrer"],
    ]);

    vi.spyOn(terminal, "hasSelection").mockReturnValue(true);
    activate(click(true), "https://example.com/selected");
    expect(open).toHaveBeenCalledTimes(3);
    expect(terminal.options.macOptionClickForcesSelection).toBe(true);
  } finally {
    display.dispose();
  }
});

function observePainting(): {
  paint: (rows: number) => void;
  refresh: Terminal["refresh"];
} {
  const refresh = vi.spyOn(Terminal.prototype, "refresh").mockImplementation(() => {});
  let paint = (_rows: number): void => {};

  vi.mocked(Terminal.prototype.open).mockImplementation(function (this: Terminal): void {
    const onRender: Terminal["onRender"] = (notify) => {
      paint = (rows) => notify({ start: 0, end: rows - 1 });

      return { dispose() {} };
    };

    Object.defineProperty(this, "onRender", { value: onRender });
  });

  return { paint: (rows) => paint(rows), refresh };
}

test("wheel reports wait for the new coordinates while typed keys continue", async (): Promise<void> => {
  const { host, display, socket, begin } = await connectedDisplay();
  const { paint } = observePainting();
  const wheelUp = "\x1b[<64;3;2M";

  vi.spyOn(FitAddon.prototype, "proposeDimensions").mockReturnValue({ cols: 20, rows: 4 });

  try {
    begin("\x1b[?1000h\x1b[?1006h");
    socket.frame({ type: "ready" });
    await vi.waitFor(() => expect(display.acceptsInput).toBe(true));
    display.syncViewportAndInput();
    host.addEventListener("wheel", () => display.terminal?.input(wheelUp));

    const sent = (): string[] =>
      socket.sent
        .filter((item) => typeof item !== "string")
        .map((data) => new TextDecoder().decode(data));

    host.dispatchEvent(new Event("wheel"));
    expect(sent()).toEqual([]);
    paint(4);
    host.dispatchEvent(new Event("wheel"));
    expect(sent()).toEqual([wheelUp]);

    socket.frame({ type: "resize", cols: 18, rows: 4 });
    await vi.waitFor(() => expect(display.terminal?.cols).toBe(18));
    host.dispatchEvent(new Event("wheel"));
    display.terminal?.input("q");
    expect(sent()).toEqual([wheelUp, "q"]);
  } finally {
    display.dispose();
  }
});

test.each([
  { button: 0, name: "primary" },
  { button: 1, name: "middle" },
  { button: 2, name: "right" },
])("the first $name click only takes over a resized mouse application", async ({ button }) => {
  const { host, display, socket, begin } = await connectedDisplay();
  const resizedDimensions = { cols: 30, rows: 5 };

  try {
    const { paint, refresh } = observePainting();

    vi.spyOn(Terminal.prototype, "focus").mockImplementation(() => {});
    vi.spyOn(FitAddon.prototype, "proposeDimensions").mockReturnValue(resizedDimensions);
    begin("\x1b[?1000h\x1b[?1006h");
    socket.frame({ type: "ready" });
    await vi.waitFor(() => expect(display.state.status).toBe("ready"));

    paint(4);

    const resizes = (): (string | Uint8Array)[] =>
      socket.sent.filter(
        (value) => typeof value === "string" && JSON.parse(value).type === "resize",
      );

    display.syncViewportAndInput();
    expect(resizes()).toHaveLength(0);

    function click(modifiers: Partial<MouseEvent> = {}): boolean[] {
      return ["mousedown", "mouseup"].map((type) =>
        host.dispatchEvent(
          Object.assign(new Event(type, { cancelable: true }), { button, ...modifiers }),
        ),
      );
    }

    expect(click({ shiftKey: true })).toEqual([true, true]);
    vi.stubGlobal("navigator", { platform: "MacIntel" });
    expect(click({ altKey: true })).toEqual([true, true]);
    expect(resizes()).toHaveLength(0);

    expect(click()).toEqual([false, false]);
    expect(resizes()).toHaveLength(1);
    expect(click()).toEqual([false, false]);
    expect(resizes()).toHaveLength(1);
    socket.frame({ type: "input.error", code: "busy", message: "queue full", outcome: "failed" });
    await vi.waitFor(() => expect(display.state.error).toBeDefined());
    expect(resizes()).toHaveLength(1);
    expect(click()).toEqual([false, false]);
    expect(resizes()).toHaveLength(2);

    socket.frame({ type: "resize", ...resizedDimensions });
    await vi.waitFor(() => expect(display.terminal?.cols).toBe(resizedDimensions.cols));
    expect(click()).toEqual([false, false]);

    const restored = "\x18\x1bc\x1b[?1000h\x1b[?1006hReady";

    socket.frame({
      type: "restore.begin",
      ...resizedDimensions,
      historyLines: 100,
      snapshotBytes: new TextEncoder().encode(restored).length,
    });

    socket.output(restored);
    socket.frame({ type: "ready" });

    await vi.waitFor(() => {
      const buffer = display.terminal?.buffer.active;

      expect(buffer?.getLine(buffer.baseY)?.translateToString(true)).toBe("Ready");
    });

    await vi.waitFor(() => expect(refresh).toHaveBeenCalledWith(0, resizedDimensions.rows - 1));

    expect(click()).toEqual([false, false]);
    paint(1);
    expect(click()).toEqual([false, false]);
    paint(resizedDimensions.rows);
    expect(click()).toEqual([true, true]);
    expect(resizes()).toHaveLength(2);
  } finally {
    display.dispose();
  }
});

test.each(["click", "tap"])(
  "a %s that fits the terminal leaves history and displays the resized screen",
  async (action): Promise<void> => {
    const { display, host, socket, begin } = await connectedDisplay();

    try {
      begin("building\r\ncompiling\r\nlinking\r\ntesting\r\nContinue?");
      socket.frame({ type: "ready" });
      await vi.waitFor(() => expect(display.acceptsInput).toBe(true));
      const terminal: Terminal = display.terminal!;
      const fit: ITerminalDimensions = { cols: terminal.cols, rows: terminal.rows - 1 };

      vi.spyOn(FitAddon.prototype, "proposeDimensions").mockReturnValue(fit);
      terminal.scrollToTop();
      expect(terminal.buffer.active.viewportY).toBeLessThan(terminal.buffer.active.baseY);

      if (action === "click") {
        host.dispatchEvent(Object.assign(new Event("mousedown"), { button: 0 }));
      } else {
        display.activateKeyboard();
      }

      expect(socket.sent.at(-1)).toBe(JSON.stringify({ type: "resize", ...fit }));
      socket.frame({ type: "resize", ...fit });
      await vi.waitFor(() => expect(terminal.rows).toBe(fit.rows));
      expect(terminal.buffer.active.viewportY).toBe(terminal.buffer.active.baseY);
    } finally {
      display.dispose();
    }
  },
);

describe("fitting visible terminal panes", () => {
  const settleMs = 200;
  const initialGrid = { cols: 20, rows: 4 };
  const closePanes: (() => void)[] = [];
  const cell = { width: 10, height: 20 };

  interface Pane {
    display: TerminalDisplay;
    resize(grid: typeof initialGrid): void;
    receive(grid: typeof initialGrid): Promise<void>;
    sent(): Record<string, unknown>[];
    hide(): void;
  }

  async function openPane(layout: TerminalLayoutFit): Promise<Pane> {
    const { display, host, socket, begin, resizeHost } = await connectedDisplay();

    vi.spyOn(FitAddon.prototype, "activate").mockImplementationOnce(function (
      this: FitAddon,
    ): void {
      this.proposeDimensions = (): typeof initialGrid => {
        const { width, height } = host.getBoundingClientRect();

        return { cols: width / cell.width, rows: height / cell.height };
      };
    });

    begin("prompt");
    socket.frame({ type: "ready" });
    await vi.waitFor(() => expect(display.acceptsInput).toBe(true));
    const hide = display.followLayout(layout);

    closePanes.push((): void => {
      hide();
      display.dispose();
    });

    return {
      display,
      hide,
      resize(grid): void {
        resizeHost({ width: grid.cols * cell.width, height: grid.rows * cell.height });
      },
      async receive(grid): Promise<void> {
        socket.frame({ type: "resize", ...grid });
        await vi.waitFor(() => expect(display.terminal).toMatchObject(grid));
      },
      sent(): Record<string, unknown>[] {
        const requests: Record<string, unknown>[] = [];

        for (const frame of socket.sent) {
          if (typeof frame !== "string") {
            throw new Error("A layout change sent input bytes");
          }

          const message = record(JSON.parse(frame));

          if (message.type === "resize") {
            requests.push(message);
          }
        }

        return requests;
      },
    };
  }

  beforeEach((): void => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  });

  afterEach((): void => {
    for (const close of closePanes.splice(0)) {
      close();
    }

    vi.useRealTimers();
  });

  test("one change fits both visible panes and never the hidden one", async (): Promise<void> => {
    const layout = new TerminalLayoutFit();
    const first = await openPane(layout);
    const beside = await openPane(layout);
    const hidden = await openPane(layout);
    const wider = { cols: 40, rows: 4 };

    hidden.hide();
    await first.receive(wider);
    await beside.receive(wider);
    await hidden.receive(wider);
    vi.advanceTimersByTime(settleMs);
    expect([...first.sent(), ...beside.sent(), ...hidden.sent()]).toEqual([]);
    expect(beside.display.state.clippedColumns).toBe(wider.cols);

    const smaller = { cols: initialGrid.cols / 2, rows: initialGrid.rows / 2 };

    first.resize({ ...initialGrid, cols: smaller.cols });
    vi.advanceTimersByTime(settleMs - 1);
    first.resize(smaller);
    vi.advanceTimersByTime(settleMs);

    expect(first.sent()).toEqual([{ type: "resize", ...smaller }]);
    expect(beside.sent()).toEqual([{ type: "resize", ...initialGrid }]);
    expect(hidden.sent()).toEqual([]);
  });

  test("dragging back before a reply restores the old grid without flashing a width hint", async (): Promise<void> => {
    const pane = await openPane(new TerminalLayoutFit());
    const narrow = { cols: 10, rows: 4 };

    pane.resize(narrow);
    expect(pane.display.state.clippedColumns).toBeUndefined();
    vi.advanceTimersByTime(settleMs);
    expect(pane.display.state.clippedColumns).toBeUndefined();
    pane.resize(initialGrid);
    vi.advanceTimersByTime(settleMs);

    expect(pane.sent()).toEqual([
      { type: "resize", ...narrow },
      { type: "resize", ...initialGrid },
    ]);
  });

  test("leaving flushes a pending fit while returning keeps another device's size", async (): Promise<void> => {
    const pane = await openPane(new TerminalLayoutFit());
    const short = { cols: 20, rows: 3 };

    pane.resize(short);
    vi.advanceTimersByTime(settleMs / 2);
    Object.assign(document, { hidden: true });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(pane.sent()).toEqual([{ type: "resize", ...short }]);

    await pane.receive(short);
    await pane.receive({ cols: 40, rows: 8 });
    pane.resize({ cols: 16, rows: 3 });
    vi.advanceTimersByTime(settleMs);
    Object.assign(document, { hidden: false });
    document.dispatchEvent(new Event("visibilitychange"));
    pane.resize(initialGrid);
    vi.advanceTimersByTime(settleMs);
    expect(pane.sent()).toHaveLength(1);
    expect(pane.display.state.clippedColumns).toBe(40);
  });

  test("closing the keyboard after rotating back restores all portrait rows", async (): Promise<void> => {
    vi.spyOn(pointer, "canHover").mockReturnValue(false);
    const keyboard = vi.spyOn(viewport, "isKeyboardOpen");
    const pane = await openPane(new TerminalLayoutFit());
    const portrait = { ...initialGrid, rows: initialGrid.rows / 2 };
    const landscape = { cols: initialGrid.cols * 2, rows: 1 };

    keyboard.mockReturnValue(true);
    pane.resize(portrait);
    vi.advanceTimersByTime(settleMs);

    // The browser loses the keyboard measurement when the orientation changes.
    keyboard.mockReturnValue(false);
    for (const grid of [landscape, portrait]) {
      pane.resize(grid);
      vi.advanceTimersByTime(settleMs);
      await pane.receive(grid);
    }

    pane.resize(initialGrid);
    vi.advanceTimersByTime(settleMs);

    expect(pane.sent()).toEqual([
      { type: "resize", ...landscape },
      { type: "resize", ...portrait },
      { type: "resize", ...initialGrid },
    ]);
  });

  test("turning back after reopening the keyboard restores portrait rows before input", async (): Promise<void> => {
    vi.spyOn(pointer, "canHover").mockReturnValue(false);
    const keyboard: Mock<typeof viewport.isKeyboardOpen> = vi.spyOn(viewport, "isKeyboardOpen");
    const pane: Pane = await openPane(new TerminalLayoutFit());
    const wide: typeof initialGrid = { ...initialGrid, cols: initialGrid.cols * 2 };
    const landscape: typeof initialGrid = { ...wide, rows: initialGrid.rows / 2 };
    const strip: typeof initialGrid = { ...wide, rows: 1 };
    const sideInsets: number = 2;

    keyboard.mockReturnValue(true);
    // The home screen app applies the safe area before changing the viewport width.
    pane.resize({ ...initialGrid, cols: initialGrid.cols - sideInsets });
    pane.resize(strip);
    vi.advanceTimersByTime(settleMs);
    await pane.receive(wide);

    keyboard.mockReturnValue(false);
    pane.resize(landscape);
    vi.advanceTimersByTime(settleMs);
    await pane.receive(landscape);

    keyboard.mockReturnValue(true);
    pane.resize(strip);
    pane.resize({ ...strip, cols: strip.cols + sideInsets });
    pane.resize({ ...initialGrid, rows: 1 });
    vi.advanceTimersByTime(settleMs);

    expect(pane.sent()).toEqual([
      { type: "resize", ...wide },
      { type: "resize", ...landscape },
      { type: "resize", ...initialGrid },
    ]);
  });

  test("retracting the address bar after a full return to portrait leaves the grid alone", async (): Promise<void> => {
    vi.spyOn(pointer, "canHover").mockReturnValue(false);
    const keyboard: Mock<typeof viewport.isKeyboardOpen> = vi.spyOn(viewport, "isKeyboardOpen");
    const pane: Pane = await openPane(new TerminalLayoutFit());
    const half: typeof initialGrid = { ...initialGrid, rows: initialGrid.rows / 2 };
    const landscape: typeof initialGrid = { cols: initialGrid.cols * 2, rows: 1 };
    const tallerLandscape: typeof initialGrid = { ...landscape, rows: half.rows };

    keyboard.mockReturnValue(true);
    pane.resize(half);
    vi.advanceTimersByTime(settleMs);

    keyboard.mockReturnValue(false);
    for (const grid of [landscape, tallerLandscape, initialGrid]) {
      pane.resize(grid);
      vi.advanceTimersByTime(settleMs);
      await pane.receive(grid);
    }

    pane.resize({ ...initialGrid, rows: initialGrid.rows + 1 });
    vi.advanceTimersByTime(settleMs);

    expect(pane.sent()).toEqual([
      { type: "resize", ...landscape },
      { type: "resize", ...tallerLandscape },
      { type: "resize", ...initialGrid },
    ]);
  });

  test("a fit at portrait width with the old landscape height keeps the original rows for the keyboard", async (): Promise<void> => {
    vi.spyOn(pointer, "canHover").mockReturnValue(false);
    const keyboard: Mock<typeof viewport.isKeyboardOpen> = vi.spyOn(viewport, "isKeyboardOpen");
    const pane: Pane = await openPane(new TerminalLayoutFit());
    const half: typeof initialGrid = { ...initialGrid, rows: initialGrid.rows / 2 };
    const landscape: typeof initialGrid = { cols: initialGrid.cols * 2, rows: 1 };

    keyboard.mockReturnValue(true);
    pane.resize(half);
    keyboard.mockReturnValue(false);
    pane.resize(landscape);
    vi.advanceTimersByTime(settleMs);
    await pane.receive(landscape);

    // Android can briefly stop reporting the keyboard before turning back.
    keyboard.mockReturnValue(true);
    pane.resize(landscape);
    keyboard.mockReturnValue(false);
    pane.resize({ ...landscape, rows: half.rows });
    pane.resize(half);
    vi.advanceTimersByTime(settleMs);
    await pane.receive(half);

    keyboard.mockReturnValue(true);
    pane.resize({ ...initialGrid, rows: initialGrid.rows - 1 });
    vi.advanceTimersByTime(settleMs);

    expect(pane.sent()).toEqual([
      { type: "resize", ...landscape },
      { type: "resize", ...half },
      { type: "resize", ...initialGrid },
    ]);
  });

  test("a keyboard reported on the first portrait frame restores the full grid on close", async (): Promise<void> => {
    vi.spyOn(pointer, "canHover").mockReturnValue(false);
    const keyboard: Mock<typeof viewport.isKeyboardOpen> = vi.spyOn(viewport, "isKeyboardOpen");
    const pane: Pane = await openPane(new TerminalLayoutFit());

    const landscape: typeof initialGrid = {
      cols: initialGrid.cols * 2,
      rows: initialGrid.rows / 2,
    };

    const turning: typeof initialGrid = { ...initialGrid, rows: landscape.rows };
    const portrait: typeof initialGrid = { ...initialGrid, rows: initialGrid.rows - 1 };

    // Android briefly shows a taller landscape pane before the width turns back.
    keyboard.mockReturnValue(false);
    pane.resize(landscape);
    vi.advanceTimersByTime(settleMs);
    await pane.receive(landscape);

    // Safari can report the portrait width while only one line is visible.
    keyboard.mockReturnValue(true);
    pane.resize({ ...initialGrid, rows: 1 });
    vi.advanceTimersByTime(settleMs);
    await pane.receive(turning);

    pane.resize(portrait);
    vi.advanceTimersByTime(settleMs);
    await pane.receive(portrait);

    keyboard.mockReturnValue(false);
    pane.resize(initialGrid);
    vi.advanceTimersByTime(settleMs);

    expect(pane.sent()).toEqual([
      { type: "resize", ...landscape },
      { type: "resize", ...turning },
      { type: "resize", ...portrait },
      { type: "resize", ...initialGrid },
    ]);
  });

  test("touch height changes leave the grid alone except when restoring a rotated pane", async (): Promise<void> => {
    vi.spyOn(pointer, "canHover").mockReturnValue(false);
    const keyboard = vi.spyOn(viewport, "isKeyboardOpen");
    const pane = await openPane(new TerminalLayoutFit());
    const landscape = { cols: 40, rows: 2 };
    const full = { cols: 40, rows: 4 };

    for (const rows of [5, 4, 3, 4]) {
      pane.resize({ cols: initialGrid.cols, rows });
      vi.advanceTimersByTime(settleMs);
    }

    keyboard.mockReturnValue(true);
    pane.resize({ cols: initialGrid.cols, rows: 2 });
    vi.advanceTimersByTime(settleMs);
    expect(pane.sent()).toEqual([]);

    // A browser banner can still take one row after the keyboard closes.
    keyboard.mockReturnValue(false);
    pane.resize({ cols: initialGrid.cols, rows: initialGrid.rows - 1 });
    vi.advanceTimersByTime(settleMs);
    expect(pane.sent()).toEqual([]);

    keyboard.mockReturnValue(true);
    pane.resize({ cols: initialGrid.cols, rows: 2 });
    keyboard.mockReturnValue(false);
    pane.resize(landscape);
    vi.advanceTimersByTime(settleMs);
    await pane.receive(landscape);
    pane.resize(full);
    vi.advanceTimersByTime(settleMs);

    expect(pane.sent()).toEqual([
      { type: "resize", ...landscape },
      { type: "resize", ...full },
    ]);

    await pane.receive(full);
    keyboard.mockReturnValue(true);
    pane.resize(landscape);
    await pane.receive({ cols: 80, rows: 24 });
    keyboard.mockReturnValue(false);
    pane.resize(full);
    vi.advanceTimersByTime(settleMs);
    expect(pane.sent()).toHaveLength(2);
  });
});
