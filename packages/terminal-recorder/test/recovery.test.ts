import { decodeSnapshot } from "../src/capture.js";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { expect, onTestFinished, test, vi } from "vitest";
import headless from "@xterm/headless";
import { AppError, type TerminalNotice, type TerminalScreen } from "@kiteline/shared/protocol";
import {
  recorderShutdown,
  type RecorderMessage,
  type RecoverTerminal,
  type TerminalEvent,
  type TerminalFrame,
} from "@kiteline/shared/protocol/ipc";
import { shellWords, tmux } from "@kiteline/shared/terminal/node";
import { RecordedSession } from "../src/session.js";
import { Control } from "../src/control.js";
import { prepareTerminal, terminalDirectory, removeTerminalDirectory } from "./support/terminal.js";

const transport = vi.hoisted(() => ({
  wrap: undefined as ((child: ChildProcessWithoutNullStreams) => void) | undefined,
}));

const paneDeath: RegExp = /^%subscription-changed life .* : 1(?: \d*)?\n/m;

vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();

  return {
    ...actual,
    spawn: (...args: unknown[]) => {
      const child = Reflect.apply(actual.spawn, undefined, args) as ChildProcessWithoutNullStreams;

      if (Array.isArray(args[1]) && args[1].includes("-C")) {
        transport.wrap?.(child);
      }

      return child;
    },
  };
});

// Keep tmux and its replies real; release held replies and injected notifications in one chunk.
function holdCaptureReply(options: { failMetadata?: boolean } = {}) {
  let held: Buffer[] | undefined;
  let delivered!: PassThrough;
  let captured!: () => void;
  const ready = new Promise<void>((resolve) => (captured = resolve));
  let released = false;
  const text = () => Buffer.concat(held ?? []).toString();

  transport.wrap = (child) => {
    const stdout = child.stdout;
    const stdin = child.stdin;

    delivered = new PassThrough();

    const input = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        let command = chunk.toString();

        if (!released && !held && command.includes("capture-pane")) {
          held = [];
          if (options.failMetadata) {
            command = command.replace("capture-pane ", "capture-pane -Z ");
          }
        }

        stdin.write(command, callback);
      },
    });

    Object.defineProperty(child, "stdout", { value: delivered });
    Object.defineProperty(child, "stdin", { value: input });

    stdout.on("data", (chunk: Buffer) => {
      if (!held) {
        delivered.write(chunk);
      } else {
        held.push(chunk);
        const replies = text().match(/^%(?:end|error) /gm)?.length ?? 0;

        if (replies >= 1) {
          captured();
        }
      }
    });

    stdout.on("end", () => delivered.end());
    stdout.on("error", (error) => delivered.destroy(error));
  };

  return {
    ready,
    text,
    deliver(pattern: RegExp) {
      const buffered = text();
      const match = pattern.exec(buffered);

      if (!match) {
        throw new Error("Expected a held tmux notification");
      }

      held = [
        Buffer.from(buffered.slice(0, match.index) + buffered.slice(match.index + match[0].length)),
      ];

      delivered.write(match[0]);
    },
    release() {
      released = true;
      const chunk = Buffer.concat(held!);

      held = undefined;
      delivered.write(chunk);
    },
  };
}

async function fixture(buffer: "normal" | "alternate"): Promise<{
  messages: RecorderMessage[];
  recovery: RecoverTerminal;
  send: (text: string) => Promise<string>;
  exit: () => Promise<string>;
  alive(): Promise<void>;
  recover(): RecordedSession;
  compare(session: RecordedSession): Promise<TerminalScreen & { reason: "full" }>;
}> {
  const directory = await terminalDirectory();
  const socket = join(directory, "tmux.sock");

  const options = {
    type: "create" as const,
    sessionId: "recovery",
    workspaceId: "workspace",
    socket,
    workspacePath: directory,
    shell: "/bin/bash",
    command:
      "exec " +
      shellWords([
        process.execPath,
        resolve(import.meta.dirname, "support/recovery-receiver.mjs"),
        directory,
        buffer,
      ]),
    cols: 40,
    rows: 8,
    historyLines: 100,
  };

  const config = { terminalInputBytes: 65536 };
  const messages: RecorderMessage[] = [];

  const emit = (message: RecorderMessage) => {
    messages.push(message);

    return true;
  };

  const original = new RecordedSession(options, config, emit, () => {});
  let recovered: RecordedSession | undefined;

  onTestFinished(async () => {
    transport.wrap = undefined;
    try {
      await recovered?.close();
      await original.close();
    } finally {
      await tmux(socket, ["kill-server"]).catch(() => {});
      await removeTerminalDirectory(directory);
    }
  }, 30000);

  onTestFinished(await prepareTerminal(options));
  const identity = await original.start();

  await expect.poll(() => readFile(join(directory, "ready"), "utf8")).toMatch(/^\d+$/);
  const pid = await readFile(join(directory, "ready"), "utf8");

  await expect
    .poll(() => tmux(socket, ["display-message", "-p", "#{cursor_x},#{cursor_y}"]))
    .toBe("2,1\n");

  await original.close();

  const recovery: RecoverTerminal = {
    ...identity,
    sessionId: options.sessionId,
    cols: options.cols,
    rows: options.rows,
    historyLines: options.historyLines,
  };

  return {
    messages,
    recovery,
    send: (text: string) => tmux(socket, ["send-keys", "-t", identity.paneId, "-l", text]),
    exit: () => tmux(socket, ["send-keys", "-t", identity.paneId, "-l", "q"]),
    async alive() {
      expect(await tmux(socket, ["display-message", "-p", "#{pane_pid}:#{pane_dead}"])).toBe(
        `${pid}:0\n`,
      );
    },
    recover() {
      recovered = new RecordedSession({ type: "recover", ...recovery }, config, emit, () => {});

      return recovered;
    },
    async compare(session: RecordedSession) {
      const snapshot = await session.model.observe({});

      const lines = (await tmux(socket, ["capture-pane", "-p", "-t", identity.paneId]))
        .trimEnd()
        .split("\n");

      const modelLines = snapshot.screen.map((line) => line.text);

      while (modelLines.at(-1) === "") {
        modelLines.pop();
      }

      expect(modelLines).toEqual(lines);

      expect(await tmux(socket, ["display-message", "-p", "#{cursor_x},#{cursor_y}"])).toBe(
        `${snapshot.cursor.x},${snapshot.cursor.y}\n`,
      );

      expect(snapshot.active).toBe(buffer);

      return snapshot;
    },
  };
}

// The recovery fixture uses a POSIX shell to launch the foreground process.
test.skipIf(process.platform === "win32")(
  "an attached display receives the pane layout after a resize, before the next input echo",
  async () => {
    const target = await fixture("normal");
    const session = target.recover();

    await session.start();
    await session.attach("browser", "retained");
    target.messages.length = 0;

    const cols = "BEFORE".length;
    const rows = target.recovery.rows;

    await session.control.resize(cols, rows);

    const frames = (): TerminalFrame[] =>
      target.messages.filter((message) => message.type === "frame").map((message) => message.frame);

    await expect
      .poll(frames)
      .toMatchObject([
        { type: "resize", cols, rows },
        { type: "restore.begin", cols, rows },
        { type: "ready" },
      ]);

    session.input.input("browser", Buffer.from("x"));

    const output = (): Buffer =>
      Buffer.concat(
        target.messages
          .filter((message) => message.type === "bytes")
          .map((message) => Buffer.from(message.dataBase64, "base64")),
      );

    await expect.poll(() => output().at(-1)).toBe("X".charCodeAt(0));
    const display = new headless.Terminal({ cols, rows });

    try {
      await new Promise<void>((resolve) => display.write(output(), resolve));
      const active = display.buffer.active;

      expect(active.getLine(active.baseY)?.translateToString(true)).toBe("BEFORE");
      const pane = await target.compare(session);

      expect(pane.screen[1]?.text.trim()).toBe("X");
      expect(active.getLine(active.baseY + 1)?.translateToString(true)).toBe(pane.screen[1]?.text);

      expect(pane.cursor).toMatchObject({
        x: active.cursorX,
        y: active.cursorY,
      });
    } finally {
      display.dispose();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "a resize preserves each display's choice to omit or restore scrollback",
  async (): Promise<void> => {
    const target = await fixture("normal");
    const session = target.recover();
    const { cols, rows } = target.recovery;

    await session.start();
    await target.send("x".repeat(rows * cols));

    await expect
      .poll(async (): Promise<string | undefined> => {
        const screen = await session.model.observe({ tail: rows });

        return screen.tail?.lines[0]?.text;
      })
      .toBe("BEFORE");

    await session.attach("full", "retained");
    await session.attach("limited", "screen");
    target.messages.length = 0;
    await session.control.resize(cols - 1, rows);

    const restored = (): Map<string, boolean> => {
      const limited = new Map<string, boolean>();

      for (const message of target.messages) {
        if (message.type === "frame" && message.frame.type === "restore.begin") {
          limited.set(message.attachmentId, message.frame.historyLimited);
        }
      }

      return limited;
    };

    await expect.poll(restored).toEqual(
      new Map([
        ["full", false],
        ["limited", true],
      ]),
    );

    const output = (display: string): string =>
      target.messages
        .filter((message) => message.type === "bytes")
        .filter((message) => message.attachmentId === display)
        .map((message) => Buffer.from(message.dataBase64, "base64").toString())
        .join("");

    expect(output("full")).toContain("BEFORE");
    expect(output("limited")).toContain("X");
    expect(output("limited")).not.toContain("BEFORE");
  },
);

// Held capture replies wrap POSIX child_process.spawn; Windows Control uses spawnJob instead.
test.skipIf(process.platform === "win32").each([
  { buffer: "normal" as const, mode: "output" as const, key: "o", expected: "      AFTERX" },
  { buffer: "alternate" as const, mode: "tail" as const, key: "t", expected: "  TAILX" },
])("$buffer buffer recovery preserves later output once and subsequent input", async (sample) => {
  const target = await fixture(sample.buffer);
  const delivery = holdCaptureReply();
  const session = target.recover();

  await session.start();
  const started = session.attach("display", "screen");

  await delivery.ready;
  await target.send(sample.key);
  await expect.poll(delivery.text).toContain(sample.mode === "output" ? "AFTER" : "TAIL");
  delivery.release();
  await started;
  await target.compare(session);

  const notices = () =>
    target.messages
      .filter((message) => message.type === "notice")
      .map((message) => message.notice as TerminalNotice);

  if (sample.mode === "tail") {
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toMatchObject({ state: "blocked", title: "", body: "" });

    expect(session.model.programStatus.summary()).toEqual({
      states: ["blocked"],
      records: 1,
      rootState: "blocked",
    });

    await target.send("r");
  }

  await expect
    .poll(() =>
      target.messages.some((message) => message.type === "frame" && message.frame.type === "ready"),
    )
    .toBe(true);

  session.input.input("display", Buffer.from("x"));

  await expect
    .poll(async () => {
      const snapshot = await session.model.observe({});

      return snapshot.screen.some((line) => line.text === sample.expected);
    })
    .toBe(true);

  const snapshot = await target.compare(session);
  const display = new headless.Terminal({ cols: 40, rows: 8, allowProposedApi: true });

  try {
    const bytes = target.messages
      .filter((message) => message.type === "bytes")
      .map((message) => Buffer.from(message.dataBase64, "base64"));

    await new Promise<void>((resolve) => display.write(Buffer.concat(bytes), resolve));

    expect(
      display.buffer.active.getLine(sample.mode === "tail" ? 1 : 3)?.translateToString(true),
    ).toBe(sample.expected);

    expect(display.buffer.active.cursorX).toBe(snapshot.cursor.x);
    expect(display.buffer.active.cursorY).toBe(snapshot.cursor.y);
  } finally {
    display.dispose();
  }

  if (sample.mode === "tail") {
    expect(notices()).toHaveLength(1);
  }

  await target.alive();
});

// Held capture replies wrap POSIX child_process.spawn; Windows Control uses spawnJob instead.
test.skipIf(process.platform === "win32")(
  "recovery applies layout changes following the capture reply in the same chunk",
  async () => {
    const target = await fixture("normal");
    const delivery = holdCaptureReply();
    const session = target.recover();
    const events: TerminalEvent[] = [];

    await session.start();

    const displayLifetime = new AbortController();

    const attaching = session.model.attach(
      "retained",
      () => {},
      (event) => events.push(event),
      displayLifetime.signal,
    );

    await delivery.ready;
    const resized = session.control.command("refresh-client -C 52x10");

    await expect.poll(delivery.text).toContain("52x10");
    delivery.release();
    await attaching;

    await resized;
    displayLifetime.abort();

    expect(events).toMatchObject([{ type: "resize", cols: 52, rows: 10 }]);

    expect(await session.model.observe({})).toMatchObject({
      cols: 52,
      rows: 10,
      screen: [{ text: "BEFORE" }, ...Array.from({ length: 9 }, () => ({ text: "" }))],
    });
  },
);

// Held capture replies wrap POSIX child_process.spawn; Windows Control uses spawnJob instead.
test.skipIf(process.platform === "win32")(
  "Control delivers restore, resize and output in their stream order",
  async () => {
    const target = await fixture("normal");
    const delivery = holdCaptureReply();
    const events: Array<{ type: string; cols?: number; rows?: number }> = [];
    const fault = vi.fn();

    const control = new Control(
      { type: "recover", ...target.recovery },
      {
        report: () => {},
        resize: (cols, rows) => events.push({ type: "resize", cols, rows }),
        output: () => events.push({ type: "output" }),
        dead: () => {},
        fault,
      },
      3000,
    );

    try {
      await control.start();

      const captured = control.capture(0, (lines) => {
        events.push({ type: "restore", ...decodeSnapshot(lines, 0) });
      });

      await delivery.ready;
      const resized = control.command("refresh-client -C 52x10");

      await expect.poll(delivery.text).toContain("52x10");
      await target.send("t");
      await expect.poll(delivery.text).toContain("TAIL");
      delivery.release();
      await Promise.all([captured, resized]);

      expect(events).toMatchObject([
        { type: "restore", cols: 40, rows: 8 },
        { type: "resize", cols: 52, rows: 10 },
        { type: "output" },
      ]);

      expect(fault).not.toHaveBeenCalled();
      await target.alive();
    } finally {
      await control.close();
    }
  },
);

// Held exit notifications wrap POSIX child_process.spawn; Windows Control uses spawnJob instead.
test.skipIf(process.platform === "win32").each(["after", "before"] as const)(
  "pane exit delivered %s the capture reply preserves exactly one final result",
  async (order) => {
    const target = await fixture("alternate");
    const delivery = holdCaptureReply();
    const session = target.recover();

    await session.start();
    const observation = session.model.observe({});

    await delivery.ready;
    await target.exit();
    await expect.poll(delivery.text, { timeout: 5000 }).toMatch(paneDeath);
    if (order === "before") {
      delivery.deliver(paneDeath);
    }

    delivery.release();
    await observation;

    await expect
      .poll(() => target.messages.filter((message) => message.type === "ended"))
      .toMatchObject([
        {
          type: "ended",
          result: {
            reason: "ended",
            exitCode: 23,
            explicit: false,
            snapshot: { active: "alternate" },
          },
        },
      ]);
  },
  10000,
);

test.skipIf(process.platform === "win32")(
  "shutdown waits for the final capture behind a pending observation",
  async () => {
    const target = await fixture("normal");
    const delivery = holdCaptureReply();
    const session = target.recover();

    await session.start();
    const reading = session.model.observe({});

    await delivery.ready;
    await target.exit();
    await expect.poll(delivery.text, { timeout: 5000 }).toMatch(paneDeath);
    delivery.deliver(paneDeath);

    const closing = session.close({
      type: "shutdown",
      controlDeadline: AbortSignal.timeout(recorderShutdown.controlCloseMs),
    });

    delivery.release();
    await reading;
    await closing;

    expect(target.messages.filter((message) => message.type === "ended")).toMatchObject([
      { type: "ended", result: { exitCode: 23, explicit: false, snapshot: { active: "normal" } } },
    ]);
  },
  10000,
);

// This recovery fixture wraps POSIX spawn and compares the receiver PID with pane_pid.
test.skipIf(process.platform === "win32").each(["error", "timeout", "dispose", "restore"] as const)(
  "capture %s failure leaves the program running and isolates projection errors",
  async (failure) => {
    const target = await fixture("normal");

    // Holding replies keeps capture pending until the timeout or explicit disposal rejects it.
    const delivery =
      failure === "restore" ? undefined : holdCaptureReply({ failMetadata: failure === "error" });

    const restore = vi.fn(() => {
      if (failure === "restore") {
        throw new AppError("io_error", "Restore interrupted");
      }
    });

    const control = new Control(
      { type: "recover", ...target.recovery },
      { output: () => {}, resize: () => {}, report: () => {}, dead: () => {}, fault: () => {} },
      1000,
    );

    try {
      await control.start();
      const captureFailure = control.capture(0, restore).catch((cause: unknown) => cause);

      const followingFailure =
        failure === "error"
          ? control.command("display-message -p FOLLOW").catch((cause: unknown) => cause)
          : undefined;

      if (failure === "error") {
        await delivery!.ready;
        delivery!.release();
      }

      if (failure === "dispose") {
        control.dispose(new AppError("cancelled", "Closed during capture"));
      }

      const cause = await captureFailure;

      let expectedCode: AppError["code"];

      if (failure === "error") {
        expectedCode = "command_failed";
      } else if (failure === "timeout") {
        expectedCode = "timeout";
      } else if (failure === "dispose") {
        expectedCode = "cancelled";
      } else {
        expectedCode = "io_error";
      }

      expect(cause).toMatchObject({ code: expectedCode });

      if (followingFailure) {
        expect(await followingFailure).toMatchObject({
          code: "command_failed",
          message: (cause as AppError).message,
        });
      }

      expect(restore).toHaveBeenCalledTimes(failure === "restore" ? 1 : 0);

      if (failure === "restore") {
        await expect(control.command("display-message -p LATE")).resolves.toEqual(["LATE"]);
      } else {
        await expect(control.command("display-message -p LATE")).rejects.toMatchObject({
          code: "recording_unavailable",
        });
      }

      await target.alive();
    } finally {
      await control.close();
    }
  },
);
