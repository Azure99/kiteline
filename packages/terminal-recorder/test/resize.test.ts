import { randomUUID } from "node:crypto";
import { startWithControlOutput } from "./support/control-output.js";
import { onTestFinished, expect, test } from "vitest";
import { tmux } from "@kiteline/shared/terminal/node";
import type { RecorderMessage } from "@kiteline/shared/protocol/ipc";
import { RecordedSession } from "../src/session.js";
import {
  terminalDirectory,
  removeTerminalDirectory,
  terminalShell,
  prepareTerminal,
} from "./support/terminal.js";

test("redraw keeps preceding Web and actual tmux sizes while the model parses output", async () => {
  const directory = await terminalDirectory();
  const socket = directory + "/tmux.sock";

  const options = {
    type: "create" as const,
    sessionId: "resize",
    socket,
    workspaceId: "workspace",
    workspacePath: directory,
    shell: terminalShell,
    cols: 100,
    rows: 30,
    historyLines: 1000,
  };

  const stopServer = await prepareTerminal(options);

  const session = new RecordedSession(
    options,
    { terminalInputBytes: 65536 },
    (message: RecorderMessage): boolean => {
      if (message.type === "inputReady") {
        session.input.applyInputDecision(message.requestId, "start");
      }

      return true;
    },
    () => {},
  );

  const backlog = () => {
    for (let i = 0; i < 50; i++) {
      session.model.output(Buffer.from("model backlog line ".repeat(1000) + "\r\n"));
    }
  };

  const size = async () =>
    (await tmux(socket, ["display-message", "-p", "#{pane_width} #{pane_height}"])).trim();

  onTestFinished(async () => {
    try {
      await session.end();
      await session.close();
    } finally {
      await stopServer();
      await removeTerminalDirectory(directory);
    }
  }, 30000);

  await session.start();
  backlog();
  session.input.resize("web", 130, 55);
  await session.input.redraw(randomUUID());
  expect(await size()).toBe("130 55");
  backlog();
  await session.control.resize(140, 60);
  await session.input.redraw(randomUUID());
  expect(await size()).toBe("140 60");
}, 10000);

// This fixture requires stty raw -echo and a POSIX sleep process as its receiver.
test.skipIf(process.platform === "win32")(
  "Web resize merging respects RPC boundaries and a queued expiry releases its capacity",
  async () => {
    const directory = await terminalDirectory();
    const socket = directory + "/tmux.sock";
    const sizes: { cols: number; rows: number }[] = [];
    const inputCapacity = 128;

    const options = {
      type: "create" as const,
      sessionId: "resize-queue",
      socket,
      workspaceId: "workspace",
      workspacePath: directory,
      shell: terminalShell,
      command: "stty raw -echo; exec sleep 60",
      cols: 100,
      rows: 5,
      historyLines: 100,
    };

    const stopServer = await prepareTerminal(options);

    const session = new RecordedSession(
      options,
      { terminalInputBytes: inputCapacity },
      (message: RecorderMessage): boolean => {
        if (message.type === "inputReady") {
          session.input.applyInputDecision(message.requestId, "start");
        }

        if (message.type === "frame" && message.frame.type === "resize") {
          sizes.push({ cols: message.frame.cols, rows: message.frame.rows });
        }

        return true;
      },
      () => {},
    );

    const size = async () =>
      (await tmux(socket, ["display-message", "-p", "#{pane_width} #{pane_height}"])).trim();

    onTestFinished(async () => {
      await session.end();
      await session.close();
      await stopServer();
      await removeTerminalDirectory(directory);
    }, 30000);

    const { output } = await startWithControlOutput(() => session.start());

    onTestFinished(() => {
      output.resume();
    });

    await session.attach("web", "screen");
    session.input.resize("web", 110, 6);
    session.input.resize("web", 120, 7);

    const rpc = session.input
      .operation({
        id: randomUUID(),
        type: "session.resize",
        cols: 130,
        rows: 8,
        deadline: Date.now() + 2000,
      })
      .then((result) => {
        expect([session.model.cols, session.model.rows]).toEqual([130, 8]);

        return result;
      });

    session.input.resize("web", 140, 9);
    session.input.resize("web", 150, 10);
    expect(await rpc).toEqual({ cols: 130, rows: 8 });

    const last = await session.input.operation({
      id: randomUUID(),
      type: "session.send",
      input: { type: "text", text: "" },
      deadline: Date.now() + 2000,
    });

    expect(last).toMatchObject({ input: { inputSeq: 0 } });

    expect(sizes).toEqual([
      { cols: 120, rows: 7 },
      { cols: 130, rows: 8 },
      { cols: 150, rows: 10 },
    ]);

    expect(await size()).toBe("150 10");

    output.pause();
    session.input.resize("reader", 150, 10);

    const waitingId = randomUUID();

    const waiting = session.input.operation({
      id: waitingId,
      type: "session.send",
      input: { type: "paste", text: "queued", enter: true },
      deadline: Date.now() + 2000,
    });

    const cancelled = expect(waiting).rejects.toMatchObject({
      code: "cancelled",
      outcome: "failed",
    });

    session.input.applyInputDecision(waitingId, "cancelled");
    await cancelled;

    const expired = expect(
      session.input.operation({
        id: randomUUID(),
        type: "session.resize",
        cols: 180,
        rows: 12,
        deadline: Date.now() + 300,
      }),
    ).rejects.toMatchObject({ code: "timeout", outcome: "failed" });

    await expired;

    const fullInput = () =>
      session.input.operation({
        id: randomUUID(),
        type: "session.send",
        input: { type: "text", text: "x".repeat(inputCapacity) },
        deadline: Date.now() + 2000,
      });

    output.resume();

    const afterCancellation = await session.input.operation({
      id: randomUUID(),
      type: "session.send",
      input: { type: "text", text: "" },
      deadline: Date.now() + 2000,
    });

    expect(afterCancellation).toMatchObject({ input: { inputSeq: 0 } });
    await fullInput();
    expect(await size()).toBe("150 10");
    expect(sizes).toHaveLength(3);
  },
  10000,
);
