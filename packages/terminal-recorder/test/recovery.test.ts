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
} from "@kiteline/shared/protocol/ipc";
import { writePendingTerminalConfig, shellWords, tmux } from "@kiteline/shared/terminal/node";
import { RecordedSession } from "../src/session.js";
import { Control } from "../src/control.js";
import { terminalDirectory, removeTerminalDirectory } from "./support/terminal.js";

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
  const text = () => Buffer.concat(held ?? []).toString();

  transport.wrap = (child) => {
    const stdout = child.stdout;
    const stdin = child.stdin;

    delivered = new PassThrough();

    const input = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        let command = chunk.toString();

        if (command.includes("capture-pane")) {
          held = [];
          if (options.failMetadata) {
            command = command.replace("display-message ", "display-message -d bad ");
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

        if (replies >= 2) {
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

  await writePendingTerminalConfig(options);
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
      const snapshot = await session.model.observe({}, true);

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

// Held capture replies wrap POSIX child_process.spawn; Windows Control uses spawnJob instead.
test.skipIf(process.platform === "win32").each([
  { buffer: "normal" as const, mode: "output" as const, key: "o", expected: "      AFTERX" },
  { buffer: "alternate" as const, mode: "tail" as const, key: "t", expected: "  TAILX" },
])("$buffer buffer recovery preserves later output once and subsequent input", async (sample) => {
  const target = await fixture(sample.buffer);
  const delivery = holdCaptureReply();
  const session = target.recover();
  const started = session.start();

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
    expect(session.model.programStatus.summary()).toEqual({ states: ["blocked"], records: 1 });
    await target.send("r");
  }

  await session.attach("display", "screen", true);

  await expect
    .poll(() =>
      target.messages.some((message) => message.type === "frame" && message.frame.type === "ready"),
    )
    .toBe(true);

  session.input.input("display", Buffer.from("x"));

  await expect
    .poll(async () => {
      const snapshot = await session.model.observe({}, true);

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

    const detach = await session.model.attach(
      "retained",
      1000,
      () => {},
      (event) => events.push(event),
      new AbortController().signal,
    );

    const started = session.start();

    await delivery.ready;
    const resized = session.control.command("refresh-client -C 52x10");

    await expect.poll(delivery.text).toContain("52x10");
    delivery.release();
    await Promise.all([started, resized]);
    detach();

    // Capture matches the model's initial size, so it emits output without an initial resize.
    expect(events.slice(0, 2)).toMatchObject([
      { type: "output" },
      { type: "resize", cols: 52, rows: 10 },
    ]);

    expect(await session.model.observe({}, true)).toMatchObject({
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
        restore: (screen) => events.push({ type: "restore", ...screen }),
        resize: (cols, rows) => events.push({ type: "resize", cols, rows }),
        output: () => events.push({ type: "output" }),
        dead: () => {},
        fault,
      },
      3000,
    );

    try {
      await control.start();
      const captured = control.capture();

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
  "pane exit delivered %s the capture reply preserves recovery failure",
  async (order) => {
    const target = await fixture("alternate");

    target.messages.length = 0;
    const delivery = holdCaptureReply();
    const session = target.recover();
    const started = session.start().catch((cause: unknown) => cause);

    await delivery.ready;
    await target.exit();
    await expect.poll(delivery.text, { timeout: 5000 }).toMatch(paneDeath);
    if (order === "before") {
      delivery.deliver(paneDeath);

      await expect
        .poll(() => target.messages.some((message) => message.type === "ended"))
        .toBe(true);
    }

    delivery.release();
    const cause = await started;

    if (order === "after") {
      expect(cause).toMatchObject({ code: "recording_unavailable" });
    } else {
      expect(cause).toBeInstanceOf(Error);
      expect(cause).toMatchObject({ message: "Control closed" });
      expect(cause).not.toBeInstanceOf(AppError);
    }

    expect(target.messages).toEqual([
      ...(order === "after"
        ? [
            {
              type: "program.status",
              sessionId: "recovery",
              summary: { states: [], records: 0 },
            },
          ]
        : []),
      expect.objectContaining({
        type: "ended",
        sessionId: "recovery",
        result: expect.objectContaining({ reason: "ended", exitCode: 23, explicit: false }),
      }),
    ]);

    const ending = target.messages.find((message) => message.type === "ended");

    if (ending?.type !== "ended") {
      throw new Error("Expected the terminal end result");
    }

    if (order === "before") {
      expect(ending.result).not.toHaveProperty("snapshot");
      expect(ending.result.snapshotError).toMatchObject({ code: "recording_unavailable" });
    } else {
      expect(ending.result.snapshot).toBeDefined();
    }
  },
  10000,
);

// Hold the capture reply on the real POSIX control stream until shutdown interrupts recovery.
test.skipIf(process.platform === "win32")(
  "a failed recovery waits for a queued natural exit during shutdown",
  async (): Promise<void> => {
    const target: Awaited<ReturnType<typeof fixture>> = await fixture("normal");
    const delivery: ReturnType<typeof holdCaptureReply> = holdCaptureReply();
    const session: RecordedSession = target.recover();

    const messagesAtFailure: Promise<RecorderMessage[]> = session.start().then(
      (): never => {
        throw new Error("Interrupted recovery unexpectedly succeeded");
      },
      (error: unknown): RecorderMessage[] => {
        expect(error).toBeInstanceOf(Error);

        return [...target.messages];
      },
    );

    await delivery.ready;
    let resume!: () => void;

    const blocked: Promise<void> = new Promise<void>((resolve: () => void): void => {
      resume = resolve;
    });

    onTestFinished((): void => resume());
    const queued: Promise<void> = session.model.ordered((): Promise<void> => blocked);

    await target.exit();

    await expect
      .poll(delivery.text, { timeout: recorderShutdown.controlCloseMs })
      .toMatch(paneDeath);

    delivery.deliver(paneDeath);

    const closing: Promise<void> = session.close({
      type: "shutdown",
      controlDeadline: AbortSignal.timeout(recorderShutdown.controlCloseMs),
    });

    await vi.waitUntil((): boolean => session.control.signal.aborted);
    resume();
    await queued;
    await closing;

    expect(await messagesAtFailure).toMatchObject([
      { type: "ended", result: { exitCode: 23, explicit: false } },
    ]);
  },
);

// This recovery fixture wraps POSIX spawn and compares the receiver PID with pane_pid.
test.skipIf(process.platform === "win32").each(["error", "timeout", "dispose", "restore"] as const)(
  "capture %s failure makes recording unavailable and leaves the program running",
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
      { output: () => {}, resize: () => {}, restore, dead: () => {}, fault: () => {} },
      1000,
    );

    try {
      await control.start();
      const captureFailure = control.capture().catch((cause: unknown) => cause);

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

      await expect(control.command("display-message -p LATE")).rejects.toMatchObject({
        code: "recording_unavailable",
      });

      await target.alive();
    } finally {
      await control.close();
    }
  },
);
