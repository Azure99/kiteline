import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Writable } from "node:stream";
import { expect, onTestFinished, test, vi } from "vitest";
import { setTimeout as delay } from "node:timers/promises";
import * as terminalNode from "@kiteline/shared/terminal/node";
import { terminalEndedResultBytes, limits } from "@kiteline/shared/protocol";
import { tmux, tmuxServerMissing } from "@kiteline/shared/terminal/node";
import type {
  CreateTerminal,
  RecorderMessage,
  RecorderRequest,
} from "@kiteline/shared/protocol/ipc";
import {
  terminalDirectory,
  removeTerminalDirectory,
  terminalShell,
  prepareTerminal,
  nodeCommand,
  terminalCommand,
} from "./support/terminal.js";
import { JsonWriter, readLines } from "@kiteline/shared/protocol/stdio";
import { Model } from "../src/model.js";
import { RecordedSession } from "../src/session.js";

function model(cols = 500, rows = 200): Model {
  const result = new Model(
    { cols, rows, historyLines: 100 },
    {
      fault: (error) => {
        throw error;
      },
      backlogChanged: () => {},
    },
  );

  onTestFinished(() => result.dispose());

  return result;
}

test("end projection keeps whole bottom rows under the complete UTF-8 result budget", async () => {
  const terminal = model();
  const line = "\x1b[31m界\x1b[32mx".repeat(166);

  terminal.output(Buffer.from((line + "\r\n").repeat(199) + "\x1b[34mLAST\x1b[0m"));
  await terminal.ordered(() => {});

  await expect(terminal.observe({ attrs: true }, false)).rejects.toMatchObject({
    code: "limit_exceeded",
  });

  const result = terminal.endResult({ exitCode: 0xffffffff, explicit: false, historyGap: true });

  expect(result).toMatchObject({
    reason: "ended",
    exitCode: 0xffffffff,
    explicit: false,
    snapshot: {
      rows: 200,
      historyGap: true,
    },
  });

  const snapshot = result.snapshot;

  if (!snapshot || snapshot.screenOmitted === undefined) {
    throw new Error("Expected a terminal end snapshot with an omitted-row count");
  }

  expect(snapshot.position).toEqual({ epoch: expect.any(String), seq: expect.any(Number) });
  expect(snapshot.screenOmitted).toBeGreaterThan(0);
  expect(snapshot.screenOmitted + snapshot.screen.length).toBe(200);
  expect(snapshot.screen.at(-1)?.text).toBe("LAST");
  expect(snapshot.cursor.y).toBe(199);
  expect(snapshot).not.toHaveProperty("tail");
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(terminalEndedResultBytes);

  expect(Buffer.byteLength(JSON.stringify(result))).toBeGreaterThan(
    terminalEndedResultBytes - 30000,
  );

  expect(
    Buffer.byteLength(JSON.stringify({ type: "ended", sessionId: "abcdef123456", result })),
  ).toBeLessThan(limits.controlMessageBytes);
});

test("oversized non-row metadata preserves ended with a snapshot diagnostic", async () => {
  const terminal = model(80, 24);
  const message = "界".repeat(682);

  for (let i = 0; i < 256; i++) {
    terminal.programStatus.apply(
      {
        id: `w${i}`,
        state: "done",
        msg: message,
        title: "x".repeat(192),
      },
      0,
    );
  }

  const result = terminal.endResult({ exitCode: 7, explicit: false, historyGap: false });

  expect(result).toEqual({
    reason: "ended",
    exitCode: 7,
    explicit: false,
    snapshotError: {
      code: "limit_exceeded",
      message: "Terminal end result metadata exceeds the size limit",
      details: undefined,
    },
  });

  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(terminalEndedResultBytes);
});

test("a final-screen diagnostic shares the complete result budget with styled rows", async () => {
  const terminal = model();
  const line = "\x1b[31m界\x1b[32mx".repeat(166);

  terminal.output(Buffer.from((line + "\r\n").repeat(199) + "LAST"));
  await terminal.ordered(() => {});

  const snapshotError = {
    code: "recording_unavailable" as const,
    message: "Final screen may omit output written after recording stopped",
  };

  const result = terminal.endResult({
    exitCode: 7,
    explicit: false,
    historyGap: false,
    snapshotError,
  });

  expect(result.snapshotError).toEqual(snapshotError);
  expect(result.snapshot?.screen.at(-1)?.text).toBe("LAST");
  expect(result.snapshot?.screenOmitted).toBeGreaterThan(0);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(terminalEndedResultBytes);
});

test("end projection trims whole rows when status metadata pushes a screen over the message budget", async () => {
  const terminal = model();
  const row = "\x1b[38;5;1mX\x1b[38;5;2mX".repeat(250) + "\r\n";

  terminal.output(Buffer.from(row));
  await terminal.ordered(() => {});
  const sample = await terminal.observe({ attrs: true }, false);

  if (!("screen" in sample)) {
    throw new Error("Expected the live sample screen");
  }

  const renderedRow = sample.screen.find((line) => line.text.includes("X"));

  if (!renderedRow) {
    throw new Error("Expected the styled sample row");
  }

  const rowBytes = Buffer.byteLength(JSON.stringify(renderedRow));
  const rowsBelowMessageBudget = 4;
  const filledRows = Math.floor(limits.controlMessageBytes / rowBytes) - rowsBelowMessageBudget;

  expect(filledRows).toBeGreaterThan(1);
  expect(filledRows).toBeLessThan(sample.rows);
  terminal.output(Buffer.from(row.repeat(filledRows - 1)));
  await terminal.ordered(() => {});
  for (let i = 0; i < 64; i++) {
    terminal.programStatus.apply({ id: `child${i}`, state: "done", msg: "m".repeat(2048) }, 0);
  }

  const live = await terminal.observe({ attrs: true }, false);

  expect("screen" in live).toBe(true);
  if (!("screen" in live)) {
    throw new Error("Expected the full live screen");
  }

  const lineBytes = live.screen.reduce(
    (bytes, line) => bytes + Buffer.byteLength(JSON.stringify(line)),
    0,
  );

  expect(lineBytes).toBeLessThan(limits.controlMessageBytes);

  const stream = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });

  const writer = new JsonWriter(stream);

  onTestFinished(() => {
    writer.close();
    stream.destroy();
  });

  expect(() =>
    writer.send({ type: "reply", reply: { id: "live", outcome: "succeeded", result: live } }),
  ).toThrowError(expect.objectContaining({ code: "limit_exceeded" }));

  const result = terminal.endResult({ exitCode: 37, explicit: false, historyGap: false });

  expect(result.snapshot?.programStatus).toHaveLength(64);
  expect(result.snapshot?.screenOmitted).toBeGreaterThan(0);
  expect(result).not.toHaveProperty("snapshotError");
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(terminalEndedResultBytes);
  expect(writer.send({ type: "ended", sessionId: "envelope", result })).toBe(true);
});

test("multiple full end events retain independent budgets and FIFO ordering", async () => {
  let release!: () => void;
  const output: RecorderMessage[] = [];

  const stream = new Writable({
    highWaterMark: 1,
    write(chunk: Buffer, _encoding, callback) {
      output.push(JSON.parse(chunk.toString()) as RecorderMessage);
      if (output.length === 1) {
        release = callback;
      } else {
        callback();
      }
    },
  });

  const writer = new JsonWriter(stream);

  onTestFinished(() => {
    writer.close();
    stream.destroy();
  });

  const kill = vi.spyOn(terminalNode, "killTerminalServer").mockResolvedValue({
    exitCode: null,
    explicit: true,
  });

  onTestFinished(() => kill.mockRestore());

  expect(
    writer.send({ type: "reply", reply: { id: "first", outcome: "succeeded", result: {} } }),
  ).toBe(true);

  for (let index = 0; index < 4; index++) {
    const sessionId = `large-${index}`;

    const session = new RecordedSession(
      {
        type: "create",
        sessionId,
        workspaceId: "workspace",
        socket: join("not-started", sessionId, "tmux.sock"),
        workspacePath: ".",
        shell: terminalShell,
        cols: 500,
        rows: 200,
        historyLines: 100,
      },
      { terminalInputBytes: 65536 },
      (message, owner) => {
        if (message.type === "ended") {
          expect(owner).toBe(`ended:${sessionId}`);

          expect(Buffer.byteLength(JSON.stringify(message))).toBeGreaterThan(
            terminalEndedResultBytes - 30000,
          );

          expect(Buffer.byteLength(JSON.stringify(message))).toBeLessThan(
            limits.controlMessageBytes,
          );
        }

        const accepted = writer.send(message, owner);

        expect(accepted).toBe(true);

        return accepted;
      },
      () => {},
    );

    onTestFinished(() => session.close());
    session.model.output(Buffer.from(("\x1b[31mx\x1b[32my".repeat(250) + "\r\n").repeat(200)));
    await session.end();
    await session.close();

    expect(
      writer.send({
        type: "reply",
        reply: { id: sessionId, outcome: "succeeded", result: { reason: "ended" } },
      }),
    ).toBe(true);
  }

  writer.discard("detached-display");
  release();
  await expect.poll(() => output.filter((message) => message.type === "ended").length).toBe(4);
  await expect.poll(() => output.at(-1)).toMatchObject({ type: "reply", reply: { id: "large-3" } });
  for (let index = 0; index < 4; index++) {
    const sessionId = `large-${index}`;

    const eventIndex = output.findIndex(
      (message) => message.type === "ended" && message.sessionId === sessionId,
    );

    const replyIndex = output.findIndex(
      (message) => message.type === "reply" && message.reply.id === sessionId,
    );

    expect(eventIndex).toBeGreaterThan(0);
    expect(replyIndex).toBeGreaterThan(eventIndex);
  }
});

test.each([
  { reading: "normally", pauseMs: 0 },
  { reading: "after a 3.5-second pipe pause", pauseMs: 3500 },
])(
  "the real recorder delivers several full end events $reading and keeps live input usable",
  async ({ pauseMs }) => {
    const screenCols = 500;
    const screenRows = 200;
    const directory = await terminalDirectory();

    onTestFinished(() => removeTerminalDirectory(directory));

    const child = spawn(
      process.execPath,
      [
        resolve("packages/terminal-recorder/dist/main.js"),
        "--agent",
        JSON.stringify({ terminalInputBytes: 65536 }),
      ],
      { stdio: "pipe" },
    );

    const closed = new Promise<void>((resolve) => child.on("close", () => resolve()));

    onTestFinished(async () => {
      child.stdout.resume();
      child.kill("SIGKILL");
      await closed;
    });

    const messages: RecorderMessage[] = [];

    type Reply = Extract<RecorderMessage, { type: "reply" }>;

    const callbacks = new Map<
      string,
      { resolve: (message: Reply) => void; reject: (error: Error) => void }
    >();

    let stderr = "";

    child.stderr.on("data", (data: Buffer) => {
      stderr += data.toString();
    });

    child.on("close", () => {
      for (const callback of callbacks.values()) {
        callback.reject(new Error(`Recorder closed: ${stderr}`));
      }

      callbacks.clear();
    });

    readLines(
      child.stdout,
      (line) => {
        const message = JSON.parse(line.toString()) as RecorderMessage;

        messages.push(message);
        if (message.type === "reply") {
          callbacks.get(message.reply.id)?.resolve(message);
          callbacks.delete(message.reply.id);
        }
      },
      (error) => {
        throw error;
      },
    );

    const request = (message: RecorderRequest & { id: string }): Promise<Reply> =>
      new Promise<Reply>((resolve, reject) => {
        callbacks.set(message.id, { resolve, reject });
        child.stdin.write(JSON.stringify(message) + "\n");
      });

    const source = async (
      sessionId: string,
      command: string,
    ): Promise<CreateTerminal & { type: "create" }> => {
      const root = join(directory, sessionId);

      await mkdir(root);

      const options = {
        type: "create" as const,
        sessionId,
        workspaceId: "workspace",
        socket: join(root, "tmux.sock"),
        workspacePath: root,
        shell: terminalShell,
        command,
        cols: screenCols,
        rows: screenRows,
        historyLines: 100,
      };

      const stop = await prepareTerminal(options);

      onTestFinished(stop);

      onTestFinished(async () => {
        try {
          await tmux(options.socket, ["kill-server"]);
        } catch (error) {
          if (!tmuxServerMissing(error)) {
            throw error;
          }
        }
      });

      return options;
    };

    const producer = resolve(import.meta.dirname, "support/large-end-screen-producer.mjs");

    const largePrograms = [
      { sessionId: "large-0", marker: "LAST-0", naturalExitCode: 7 },
      { sessionId: "large-1", marker: "LAST-1", naturalExitCode: 8 },
      { sessionId: "large-2", marker: "LAST-2", naturalExitCode: 9 },
      { sessionId: "large-3", marker: "LAST-3", naturalExitCode: null },
    ];

    const large = await Promise.all(
      largePrograms.map(async (program) => {
        const exitGate = join(directory, program.sessionId, "exit");

        const options = await source(
          program.sessionId,
          terminalCommand([
            process.execPath,
            producer,
            JSON.stringify({
              marker: program.marker,
              naturalExitCode: program.naturalExitCode,
              exitGate,
              cols: screenCols,
              rows: screenRows,
            }),
          ]),
        );

        return { ...program, exitGate, options };
      }),
    );

    const other = await source(
      "other",
      nodeCommand(`
    process.stdout.write("OTHER READY");
    process.stdin.on("data", chunk => process.stdout.write("INPUT:" + chunk));
    process.stdin.resume();
    setInterval(() => {}, 60000);
  `),
    );

    for (const options of [...large.map((program) => program.options), other]) {
      expect(await request({ ...options, id: `create-${options.sessionId}` })).toMatchObject({
        reply: { outcome: "succeeded" },
      });
    }

    const readinessTimeoutMs = 10000;
    let readySnapshotSequence = 0;

    await expect
      .poll(
        async () => {
          const snapshot = await request({
            type: "snapshot",
            sessionId: "other",
            id: `ready-other-${readySnapshotSequence++}`,
            options: {},
            historyGap: false,
          });

          return JSON.stringify(snapshot);
        },
        { timeout: readinessTimeoutMs },
      )
      .toContain("OTHER READY");

    await Promise.all(
      large.map(async (program) => {
        let snapshotSequence = 0;

        await expect
          .poll(
            () =>
              request({
                type: "snapshot",
                sessionId: program.sessionId,
                id: `recorded-${program.sessionId}-${snapshotSequence++}`,
                options: {},
                historyGap: false,
              }),
            { timeout: readinessTimeoutMs },
          )
          .toMatchObject({
            reply: {
              outcome: "succeeded",
              result: {
                reason: "full",
                screen: expect.arrayContaining([
                  expect.objectContaining({ text: expect.stringContaining(program.marker) }),
                ]),
              },
            },
          });
      }),
    );

    const during = await source(
      "during",
      nodeCommand("process.stdout.write('DURING'); setInterval(() => {}, 60000)"),
    );

    const waitTimeoutMs = 20000;
    const maximumPauseDurationMs = 8000;
    const waitDeadline = Date.now() + waitTimeoutMs;

    const waiting = large.flatMap((program) =>
      Array.from({ length: 2 }, (_, waiter) =>
        request({
          type: "wait",
          sessionId: program.sessionId,
          id: `wait-${program.sessionId}-${waiter}`,
          options: { mode: "state", states: ["idle"], attrs: true },
          historyGap: false,
          deadline: waitDeadline,
        }),
      ),
    );

    await Promise.all(
      large.map(async (program) => {
        // This later model read completes after both earlier wait registrations.
        expect(
          await request({
            type: "snapshot",
            sessionId: program.sessionId,
            id: `registered-${program.sessionId}`,
            options: {},
            historyGap: false,
          }),
        ).toMatchObject({ reply: { outcome: "succeeded", result: { reason: "full" } } });
      }),
    );

    expect(waitDeadline - Date.now()).toBeGreaterThan(maximumPauseDurationMs);
    if (pauseMs) {
      child.stdout.pause();
    }

    const pauseStarted = performance.now();
    const pausedAt = new Date().toISOString();

    await Promise.all(
      large
        .filter((program) => program.naturalExitCode !== null)
        .map((program) => writeFile(program.exitGate, "exit")),
    );

    const explicit = request({ type: "end", sessionId: "large-3", id: "explicit" });

    const reading = request({
      type: "snapshot",
      sessionId: "other",
      id: "read-other",
      options: {},
      historyGap: false,
    });

    const creating = request({ ...during, id: "create-during" });

    if (pauseMs) {
      await expect
        .poll(() => child.stdout.readableLength, { timeout: 5000 })
        .toBeGreaterThanOrEqual(65536);

      await delay(Math.max(0, pauseMs - (performance.now() - pauseStarted)));
      const elapsedMs = performance.now() - pauseStarted;

      expect(elapsedMs).toBeGreaterThanOrEqual(3000);
      expect(elapsedMs).toBeLessThanOrEqual(maximumPauseDurationMs);
      expect(child.exitCode, stderr).toBeNull();
      child.stdout.resume();

      console.info("terminal-ended-pipe-pause", {
        pausedAt,
        resumedAt: new Date().toISOString(),
        elapsedMs: Math.round(elapsedMs),
        endingSessions: large.length,
      });
    }

    for (const reply of await Promise.all(waiting)) {
      expect(reply).toMatchObject({ reply: { outcome: "succeeded", result: { reason: "ended" } } });
    }

    expect(await explicit).toMatchObject({ reply: { outcome: "succeeded" } });
    expect(await creating).toMatchObject({ reply: { outcome: "succeeded" } });
    expect(JSON.stringify(await reading)).toContain("OTHER READY");
    const endings = messages.filter((message) => message.type === "ended");

    expect(endings).toHaveLength(4);
    for (const program of large) {
      const sessionId = program.sessionId;
      const ending = endings.find((message) => message.sessionId === sessionId);

      if (!ending) {
        throw new Error(`Missing end event for ${sessionId}`);
      }

      expect(ending).toMatchObject({
        result: {
          reason: "ended",
          exitCode: program.naturalExitCode,
          explicit: program.naturalExitCode === null,
          snapshot: { rows: screenRows },
        },
      });

      expect(JSON.stringify(ending)).toContain(program.marker);

      expect(Buffer.byteLength(JSON.stringify(ending))).toBeGreaterThan(
        terminalEndedResultBytes - 30000,
      );

      expect(Buffer.byteLength(JSON.stringify(ending))).toBeLessThan(limits.controlMessageBytes);
      const eventIndex = messages.indexOf(ending);

      for (let waiter = 0; waiter < 2; waiter++) {
        const replyIndex = messages.findIndex(
          (message) =>
            message.type === "reply" && message.reply.id === `wait-${sessionId}-${waiter}`,
        );

        expect(replyIndex).toBeGreaterThan(eventIndex);
      }
    }

    for (const reply of messages.filter(
      (message) => message.type === "reply" && message.reply.id.startsWith("wait-"),
    )) {
      expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThan(200);
    }

    expect(
      await request({
        type: "session.send",
        sessionId: "other",
        id: "input-other",
        input: { type: "text", text: "ping", enter: true },
        deadline: Date.now() + 10000,
      }),
    ).toMatchObject({ reply: { outcome: "succeeded" } });

    let reads = 0;

    await expect
      .poll(
        async () =>
          JSON.stringify(
            await request({
              type: "snapshot",
              sessionId: "other",
              id: `input-snapshot-${reads++}`,
              options: {},
              historyGap: false,
            }),
          ),
        { timeout: 10000 },
      )
      .toContain("INPUT:ping");

    expect(
      await request({
        type: "wait",
        sessionId: "other",
        id: "wait-other",
        options: { mode: "quiet", quietMs: 20 },
        historyGap: false,
        deadline: Date.now() + 10000,
      }),
    ).toMatchObject({ reply: { outcome: "succeeded", result: { reason: "quiet" } } });

    const later = await Promise.all(
      ["later-1", "later-2"].map((sessionId) =>
        source(
          sessionId,
          nodeCommand("process.stdout.write('AFTER'); setInterval(() => {}, 60000)"),
        ),
      ),
    );

    for (const options of later) {
      expect(await request({ ...options, id: `create-${options.sessionId}` })).toMatchObject({
        reply: { outcome: "succeeded" },
      });

      expect(
        await request({
          type: "end",
          sessionId: options.sessionId,
          id: `end-${options.sessionId}`,
        }),
      ).toMatchObject({ reply: { outcome: "succeeded" } });

      expect(
        messages.find(
          (message) => message.type === "ended" && message.sessionId === options.sessionId,
        ),
      ).toMatchObject({ result: { explicit: true, snapshot: expect.any(Object) } });
    }

    expect(await request({ type: "end", sessionId: "during", id: "end-during" })).toMatchObject({
      reply: { outcome: "succeeded" },
    });

    expect(child.exitCode, stderr).toBeNull();
  },
  60000,
);
