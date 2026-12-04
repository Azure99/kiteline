import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { expect, onTestFinished, test, vi } from "vitest";
import headless from "@xterm/headless";
import { AppError, type TerminalNotice } from "@kiteline/shared/protocol";
import type {
  RecorderMessage,
  RecoverTerminal,
  TerminalEvent,
} from "@kiteline/shared/protocol/ipc";
import { shellWords, tmux } from "@kiteline/shared/terminal/node";
import { RecordedSession } from "../src/session.js";
import { Control } from "../src/control.js";

const transport = vi.hoisted(() => ({
  wrap: undefined as ((child: ChildProcessWithoutNullStreams) => void) | undefined,
}));
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (...args: unknown[]) => {
      const child = Reflect.apply(actual.spawn, undefined, args) as ChildProcessWithoutNullStreams;
      if (Array.isArray(args[1]) && args[1].includes("-C")) transport.wrap?.(child);
      return child;
    },
  };
});

// Keep tmux and its replies real; only control when its stdout reaches the recorder.
function controlTransport(
  mode: "metadata" | "tail" | "error" | "hold",
  inject: () => Promise<void> = async () => {},
) {
  transport.wrap = (child) => {
    const stdout = child.stdout;
    const stdin = child.stdin;
    const delivered = new PassThrough();
    let held: Buffer[] | undefined;
    let requiredEnds = 0;
    let injecting = false;
    const input = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        let command = chunk.toString();
        const metadata = command.includes("#{pane_width}");
        const screen = command.includes("capture-pane");
        if (mode === "error" && metadata) {
          command = command.replace("display-message ", "display-message -d bad ");
          held = [];
        }
        if (
          (mode === "metadata" && metadata) ||
          (mode === "tail" && screen) ||
          (mode === "hold" && metadata)
        ) {
          held = [];
          requiredEnds = mode === "metadata" ? 1 : metadata && screen ? 2 : 1;
        }
        stdin.write(command, callback);
      },
    });
    Object.defineProperty(child, "stdout", { value: delivered });
    Object.defineProperty(child, "stdin", { value: input });
    stdout.on("data", (chunk: Buffer) => {
      if (!held) {
        delivered.write(chunk);
        return;
      }
      held.push(chunk);
      const text = Buffer.concat(held).toString();
      if (mode === "error") {
        if (text.includes("%error ") && /FOLLOW\n%end [^\n]+\n/.test(text)) {
          const buffered = Buffer.concat(held);
          held = undefined;
          delivered.write(buffered);
        }
        return;
      }
      if (mode !== "hold" && !injecting && (text.match(/^%end /gm)?.length ?? 0) >= requiredEnds) {
        injecting = true;
        void (async () => {
          await inject();
          await expect
            .poll(() => Buffer.concat(held!).toString())
            .toContain(mode === "metadata" ? "AFTER" : "TAIL");
          const buffered = Buffer.concat(held!);
          held = undefined;
          delivered.write(buffered);
        })().catch((error: Error) => delivered.destroy(error));
      }
    });
    stdout.on("end", () => delivered.end());
    stdout.on("error", (error) => delivered.destroy(error));
  };
}

function holdCaptureReply() {
  let held: Buffer[] | undefined;
  let delivered!: PassThrough;
  let captured!: () => void;
  const ready = new Promise<void>((resolve) => (captured = resolve));
  transport.wrap = (child) => {
    const stdout = child.stdout;
    const stdin = child.stdin;
    delivered = new PassThrough();
    const input = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        if (chunk.toString().includes("capture-pane")) held = [];
        stdin.write(chunk, callback);
      },
    });
    Object.defineProperty(child, "stdout", { value: delivered });
    Object.defineProperty(child, "stdin", { value: input });
    stdout.on("data", (chunk: Buffer) => {
      if (!held) delivered.write(chunk);
      else {
        held.push(chunk);
        if (
          (Buffer.concat(held)
            .toString()
            .match(/^%end /gm)?.length ?? 0) >= 2
        )
          captured();
      }
    });
    stdout.on("end", () => delivered.end());
    stdout.on("error", (error) => delivered.destroy(error));
  };
  return {
    ready,
    text: () => Buffer.concat(held ?? []).toString(),
    deliver(pattern: RegExp) {
      const text = Buffer.concat(held!).toString();
      const match = pattern.exec(text);
      if (!match) throw new Error("Expected a held tmux notification");
      held = [Buffer.from(text.slice(0, match.index) + text.slice(match.index + match[0].length))];
      delivered.write(match[0]);
    },
    release() {
      const chunk = Buffer.concat(held!);
      held = undefined;
      delivered.write(chunk);
    },
  };
}

async function fixture(buffer: "normal" | "alternate") {
  const directory = await mkdtemp("/var/tmp/kiteline-recovery-");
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
      await rm(directory, { recursive: true, force: true });
    }
  });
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
      if (snapshot.reason === "unchanged") throw new Error("Expected a full screen");
      const lines = (await tmux(socket, ["capture-pane", "-p", "-t", identity.paneId]))
        .trimEnd()
        .split("\n");
      const modelLines = snapshot.screen.map((line) => line.text);
      while (modelLines.at(-1) === "") modelLines.pop();
      expect(modelLines).toEqual(lines);
      expect(await tmux(socket, ["display-message", "-p", "#{cursor_x},#{cursor_y}"])).toBe(
        `${snapshot.cursor.x},${snapshot.cursor.y}\n`,
      );
      expect(snapshot.active).toBe(buffer);
      return snapshot;
    },
  };
}

test.each([
  { buffer: "normal" as const, mode: "metadata" as const, key: "o", expected: "      AFTERX" },
  { buffer: "alternate" as const, mode: "tail" as const, key: "t", expected: "  TAILX" },
])("$buffer recovery preserves $mode output once and subsequent input", async (sample) => {
  const target = await fixture(sample.buffer);
  controlTransport(sample.mode, () => target.send(sample.key).then(() => {}));
  const session = target.recover();
  await session.start();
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
      return (
        snapshot.reason !== "unchanged" &&
        snapshot.screen.some((line) => line.text === sample.expected)
      );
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
  if (sample.mode === "tail") expect(notices()).toHaveLength(1);
  await target.alive();
});

test("recovery applies layout changes following the capture reply in the same chunk", async () => {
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
  expect(events.slice(0, 2)).toMatchObject([
    { type: "output" },
    { type: "resize", cols: 52, rows: 10 },
  ]);
  expect(await session.model.observe({}, true)).toMatchObject({
    cols: 52,
    rows: 10,
    screen: [{ text: "BEFORE" }, ...Array.from({ length: 9 }, () => ({ text: "" }))],
  });
});

test.each(["after", "before"] as const)(
  "pane exit delivered %s the capture reply preserves recovery failure",
  async (order) => {
    const target = await fixture("alternate");
    target.messages.length = 0;
    const delivery = holdCaptureReply();
    const session = target.recover();
    const started = session.start().catch((cause: unknown) => cause);
    await delivery.ready;
    await target.exit();
    const death = /^%subscription-changed life .* : 1(?: \d*)?\n/m;
    await expect.poll(delivery.text, { timeout: 5000 }).toMatch(death);
    if (order === "before") {
      delivery.deliver(death);
      await expect
        .poll(() => target.messages.some((message) => message.type === "ended"))
        .toBe(true);
    }
    delivery.release();
    const cause = await started;
    if (order === "after") expect(cause).toMatchObject({ code: "recording_unavailable" });
    else {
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
      { type: "ended", sessionId: "recovery", exitCode: 23 },
    ]);
  },
  10000,
);

test.each(["error", "timeout", "dispose", "restore"] as const)(
  "capture %s failure makes recording unavailable and leaves the program running",
  async (failure) => {
    const target = await fixture("normal");
    if (failure === "error") controlTransport("error");
    if (failure === "timeout" || failure === "dispose") controlTransport("hold");
    const control = new Control(
      { type: "recover", ...target.recovery },
      { output: () => {}, resize: () => {}, dead: () => {}, fault: () => {} },
      1000,
    );
    try {
      await control.start();
      const restore = vi.fn(() => {
        if (failure === "restore") throw new AppError("io_error", "Restore interrupted");
      });
      const captureFailure = control.capture(restore).catch((cause: unknown) => cause);
      const followingFailure =
        failure === "error"
          ? control.command("display-message -p FOLLOW").catch((cause: unknown) => cause)
          : undefined;
      if (failure === "dispose")
        control.dispose(new AppError("cancelled", "Closed during capture"));
      const cause = await captureFailure;
      expect(cause).toMatchObject({
        code:
          failure === "error"
            ? "command_failed"
            : failure === "timeout"
              ? "timeout"
              : failure === "dispose"
                ? "cancelled"
                : "io_error",
      });
      if (followingFailure)
        expect(await followingFailure).toMatchObject({
          code: "command_failed",
          message: (cause as AppError).message,
        });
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
