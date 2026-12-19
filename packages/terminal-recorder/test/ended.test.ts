import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Writable } from "node:stream";
import { expect, onTestFinished, test, vi } from "vitest";
import { setTimeout as delay } from "node:timers/promises";
import * as terminalNode from "@kiteline/shared/terminal/node";
import { terminalEndedResultBytes, limits, type TerminalScreen } from "@kiteline/shared/protocol";
import { tmux, tmuxServerMissing } from "@kiteline/shared/terminal/node";
import type {
  CreateTerminal,
  RecorderMessage,
  RecorderRequest,
  TerminalIdentity,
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

type CreateRequest = CreateTerminal & { type: "create" };

type Reply = Extract<RecorderMessage, { type: "reply" }>;

type EndEvent = Extract<RecorderMessage, { type: "ended" }>;

interface LargeProgram {
  sessionId: string;
  marker: string;
  naturalExitCode: number | null;
}

interface PreparedProgram extends LargeProgram {
  options: CreateRequest;
  exitGate: string;
}

interface RunningRecorder {
  child: ChildProcessWithoutNullStreams;
  closed: Promise<void>;
  stderr(): string;
  messages: RecorderMessage[];
  large: PreparedProgram[];
  request(message: RecorderRequest & { id: string }): Promise<Reply>;
  prepareSource(sessionId: string, command: string): Promise<CreateRequest>;
}

const screenCols: number = 500;
const screenRows: number = 200;
const readinessTimeoutMs: number = 10_000;
const shutdownTimeoutMs: number = 10_000;
const recorderTestTimeoutMs: number = 60_000;
const pipePauseMs: number = 3_500;
const singleProgram: LargeProgram = { sessionId: "large-0", marker: "LAST-0", naturalExitCode: 7 };

const naturalPrograms: LargeProgram[] = [
  singleProgram,
  { sessionId: "large-1", marker: "LAST-1", naturalExitCode: 8 },
  { sessionId: "large-2", marker: "LAST-2", naturalExitCode: 9 },
];

async function startRecorderWithLargeScreens(
  largePrograms: LargeProgram[],
): Promise<RunningRecorder> {
  const directory: string = await terminalDirectory();

  onTestFinished((): Promise<void> => removeTerminalDirectory(directory));

  const child: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    [
      resolve("packages/terminal-recorder/dist/main.js"),
      "--agent",
      JSON.stringify({ terminalInputBytes: 65536 }),
    ],
    { stdio: "pipe" },
  );

  const closed: Promise<void> = new Promise<void>((resolve): void => {
    child.on("close", (): void => resolve());
  });

  onTestFinished(async (): Promise<void> => {
    child.stdout.resume();
    child.kill("SIGKILL");
    await closed;
  });

  const messages: RecorderMessage[] = [];

  const callbacks: Map<
    string,
    { resolve: (message: Reply) => void; reject: (error: Error) => void }
  > = new Map();

  let stderr: string = "";

  child.stderr.on("data", (data: Buffer): void => {
    stderr += data.toString();
  });

  child.on("close", (): void => {
    for (const callback of callbacks.values()) {
      callback.reject(new Error(`Recorder closed: ${stderr}`));
    }

    callbacks.clear();
  });

  readLines(
    child.stdout,
    (line: Buffer): void => {
      const message: RecorderMessage = JSON.parse(line.toString());

      messages.push(message);
      if (message.type === "reply") {
        callbacks.get(message.reply.id)?.resolve(message);
        callbacks.delete(message.reply.id);
      }
    },
    (error: Error): void => {
      throw error;
    },
  );

  const request: RunningRecorder["request"] = (
    message: RecorderRequest & { id: string },
  ): Promise<Reply> =>
    new Promise<Reply>((resolve, reject): void => {
      callbacks.set(message.id, { resolve, reject });
      child.stdin.write(JSON.stringify(message) + "\n");
    });

  const prepareSource: RunningRecorder["prepareSource"] = async (
    sessionId: string,
    command: string,
  ): Promise<CreateRequest> => {
    const root: string = join(directory, sessionId);

    await mkdir(root);

    const options: CreateRequest = {
      type: "create",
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

    const stop: () => Promise<void> = await prepareTerminal(options);

    onTestFinished(stop);

    onTestFinished(async (): Promise<void> => {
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

  const producer: string = resolve(import.meta.dirname, "support/large-end-screen-producer.mjs");

  const large: PreparedProgram[] = await Promise.all(
    largePrograms.map(async (program: LargeProgram): Promise<PreparedProgram> => {
      const exitGate: string = join(directory, program.sessionId, "exit");

      const options: CreateRequest = await prepareSource(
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

  for (const { options } of large) {
    expect(await request({ ...options, id: `create-${options.sessionId}` })).toMatchObject({
      reply: { outcome: "succeeded" },
    });
  }

  await Promise.all(
    large.map(async (program: PreparedProgram): Promise<void> => {
      let snapshotSequence: number = 0;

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

  return { child, closed, stderr: (): string => stderr, messages, large, request, prepareSource };
}

async function readPaneAndClientState(program: PreparedProgram): Promise<string> {
  const state: string = await tmux(program.options.socket, [
    "display-message",
    "-p",
    "paneDead=#{pane_dead} attachedClients=#{session_attached}",
  ]);

  return state.trim();
}

async function pauseOutputAndWaitForNaturalExits(recorder: RunningRecorder): Promise<void> {
  const { child, large }: RunningRecorder = recorder;

  child.stdout.pause();

  for (const program of large) {
    if (program.naturalExitCode === null) {
      continue;
    }

    await writeFile(program.exitGate, "exit");

    // The pane is dead and the recorder has detached its control client.
    await expect
      .poll((): Promise<string> => readPaneAndClientState(program), { timeout: readinessTimeoutMs })
      .toBe("paneDead=1 attachedClients=0");
  }

  await expect
    .poll((): number => child.stdout.readableLength, { timeout: readinessTimeoutMs })
    .toBeGreaterThanOrEqual(child.stdout.readableHighWaterMark);
}

function requestRecorderStop(child: ChildProcessWithoutNullStreams): void {
  if (process.platform === "win32") {
    child.stdin.end();
  } else {
    child.kill("SIGTERM");
  }
}

test.skipIf(process.platform === "win32")(
  "create reports failure when the missing workspace prevents spawning tmux",
  async (): Promise<void> => {
    const recorder: RunningRecorder = await startRecorderWithLargeScreens([]);
    const source: CreateRequest = await recorder.prepareSource("missing", "read input");

    const response: Reply = await recorder.request({
      ...source,
      workspacePath: join(source.workspacePath, "absent"),
      id: "create-missing",
    });

    expect(response.reply).toMatchObject({ outcome: "failed", error: { code: "not_found" } });
    await expect(tmux(source.socket, ["list-panes"])).rejects.toSatisfy(tmuxServerMissing);
  },
);

test("create reports an unknown outcome when the control client disconnects with a live pane", async (): Promise<void> => {
  const recorder: RunningRecorder = await startRecorderWithLargeScreens([]);

  const source: CreateRequest = await recorder.prepareSource(
    "detached",
    nodeCommand("process.stdin.resume()"),
  );

  if (process.platform === "win32") {
    await tmux(source.socket, ["set-hook", "-g", "after-new-session", "detach-client"]);
  } else {
    const { pendingConfig } = terminalNode.sessionFiles(dirname(source.socket));

    await appendFile(pendingConfig, "set-hook -g after-new-session 'detach-client'\n");
  }

  const response: Reply = await recorder.request({ ...source, id: "create-detached" });

  expect(response.reply).toMatchObject({
    outcome: "unknown",
    error: { code: "io_error" },
    result: { sessionId: source.sessionId },
  });

  expect(await tmux(source.socket, ["display-message", "-p", "#{pane_dead}"])).toBe("0\n");
});

test(
  "recorder shutdown delivers every full end event when reading resumes",
  async (): Promise<void> => {
    const recorder: RunningRecorder = await startRecorderWithLargeScreens([
      ...naturalPrograms,
      { sessionId: "large-3", marker: "LAST-3", naturalExitCode: 10 },
    ]);

    await pauseOutputAndWaitForNaturalExits(recorder);
    requestRecorderStop(recorder.child);
    await delay(pipePauseMs);

    if (process.platform !== "win32") {
      // A repeated stop signal must not interrupt an in-progress drain.
      expect(recorder.child.kill("SIGTERM")).toBe(true);
    }

    recorder.child.stdout.resume();
    await recorder.closed;

    expect(recorder.child.exitCode, recorder.stderr()).toBe(0);

    const endings: EndEvent[] = recorder.messages.filter(
      (message: RecorderMessage): message is EndEvent => message.type === "ended",
    );

    expect(endings.map((event: EndEvent): string => event.sessionId)).toEqual(
      recorder.large.map((program: PreparedProgram): string => program.sessionId),
    );

    for (const program of recorder.large) {
      const ending: EndEvent | undefined = endings.find(
        (event: EndEvent): boolean => event.sessionId === program.sessionId,
      );

      if (!ending) {
        throw new Error(`Missing final event for ${program.sessionId}`);
      }

      const snapshot: TerminalScreen | undefined = ending.result.snapshot;

      if (!snapshot || snapshot.screenOmitted === undefined) {
        throw new Error(`Missing final screen for ${program.sessionId}`);
      }

      expect(ending.result).toMatchObject({
        reason: "ended",
        exitCode: program.naturalExitCode,
        explicit: false,
      });

      expect(snapshot.screenOmitted).toBeGreaterThan(0);
      expect(snapshot.screenOmitted + snapshot.screen.length).toBe(screenRows);
      expect(snapshot.screen.at(-1)?.text).toContain(program.marker);
      expect(snapshot.screen.at(0)?.attrs).toHaveLength(screenCols);
    }
  },
  recorderTestTimeoutMs,
);

test(
  "recorder shutdown finishes an accepted end request before closing its output",
  async (): Promise<void> => {
    const target: LargeProgram = {
      sessionId: "end-target",
      marker: "TARGET",
      naturalExitCode: null,
    };

    const other: LargeProgram = { sessionId: "unaffected", marker: "OTHER", naturalExitCode: null };

    const recorder: RunningRecorder = await startRecorderWithLargeScreens([
      singleProgram,
      target,
      other,
    ]);

    await pauseOutputAndWaitForNaturalExits(recorder);
    const end: RecorderRequest = { type: "end", id: "end-target", sessionId: target.sessionId };

    recorder.child.stdin.end(JSON.stringify(end) + "\n");

    const unaffected: PreparedProgram | undefined = recorder.large.find(
      (program: PreparedProgram): boolean => program.sessionId === other.sessionId,
    );

    if (!unaffected) {
      throw new Error("Missing the live session");
    }

    // Wait for the other control client to detach so that EOF was handled under backpressure.
    await expect
      .poll((): Promise<string> => readPaneAndClientState(unaffected), {
        timeout: readinessTimeoutMs,
      })
      .toBe("paneDead=0 attachedClients=0");

    recorder.child.stdout.resume();
    await recorder.closed;
    expect(recorder.child.exitCode, recorder.stderr()).toBe(0);

    const finalMessages: RecorderMessage[] = recorder.messages.filter(
      (message: RecorderMessage): boolean =>
        message.type === "ended" || (message.type === "reply" && message.reply.id === end.id),
    );

    expect(finalMessages.map((message: RecorderMessage): string => message.type)).toEqual([
      "ended",
      "ended",
      "reply",
    ]);

    expect(finalMessages).toMatchObject([
      { type: "ended", sessionId: singleProgram.sessionId },
      {
        type: "ended",
        sessionId: target.sessionId,
        result: {
          exitCode: null,
          explicit: true,
          snapshot: {
            screen: expect.arrayContaining([
              expect.objectContaining({ text: expect.stringContaining(target.marker) }),
            ]),
          },
        },
      },
      { type: "reply", reply: { id: end.id, outcome: "succeeded" } },
    ]);
  },
  recorderTestTimeoutMs,
);

test.skipIf(process.platform === "win32")(
  "recorder shutdown reports an unconfirmed end before the agent has to kill it",
  async (): Promise<void> => {
    const recorder: RunningRecorder = await startRecorderWithLargeScreens([singleProgram]);

    const pending: CreateRequest = await recorder.prepareSource(
      "pending",
      nodeCommand("process.stdin.resume()"),
    );

    expect(await recorder.request({ ...pending, id: "create-pending" })).toMatchObject({
      reply: { outcome: "succeeded" },
    });

    await pauseOutputAndWaitForNaturalExits(recorder);

    const serverPid: number = Number(
      await tmux(pending.socket, ["display-message", "-p", "#{pid}"]),
    );

    expect(serverPid).toBeGreaterThan(0);
    process.kill(serverPid, "SIGSTOP");

    try {
      const end: RecorderRequest = { type: "end", id: "end-pending", sessionId: pending.sessionId };

      recorder.child.stdin.end(JSON.stringify(end) + "\n");
      await delay(pipePauseMs);
      recorder.child.stdout.resume();

      await expect
        .poll((): number | null => recorder.child.exitCode, {
          timeout: limits.interactionTimeout - pipePauseMs,
        })
        .toBe(0);
    } finally {
      process.kill(serverPid, "SIGCONT");
    }

    await recorder.closed;

    expect(
      recorder.messages.filter((message: RecorderMessage): boolean => message.type === "ended"),
    ).toMatchObject([
      {
        sessionId: singleProgram.sessionId,
        result: {
          exitCode: singleProgram.naturalExitCode,
          snapshot: {
            screen: expect.arrayContaining([
              expect.objectContaining({ text: expect.stringContaining(singleProgram.marker) }),
            ]),
          },
        },
      },
    ]);

    expect(recorder.messages).toContainEqual(
      expect.objectContaining({
        type: "reply",
        reply: expect.objectContaining({
          id: "end-pending",
          outcome: "unknown",
          error: expect.objectContaining({ code: "timeout" }),
        }),
      }),
    );
  },
  recorderTestTimeoutMs,
);

test.skipIf(process.platform === "win32")(
  "recorder shutdown rejects an end before issuing kill-server when recovery is still waiting for tmux",
  async (): Promise<void> => {
    const recorder: RunningRecorder = await startRecorderWithLargeScreens([]);

    const source: CreateRequest = await recorder.prepareSource(
      "recovering",
      nodeCommand("process.stdin.resume()"),
    );

    const original: RecordedSession = new RecordedSession(
      source,
      { terminalInputBytes: 65536 },
      (): boolean => true,
      (): void => {},
    );

    onTestFinished((): Promise<void> => original.close());
    const identity: TerminalIdentity = await original.start();

    await original.close();

    const serverPid: number = Number(
      await tmux(source.socket, ["display-message", "-p", "#{pid}"]),
    );

    expect(serverPid).toBeGreaterThan(0);
    process.kill(serverPid, "SIGSTOP");

    try {
      const sessionId: string = source.sessionId;

      const recovery: Promise<Reply> = recorder.request({
        type: "recover",
        id: "recover",
        sessionId,
        ...identity,
        cols: source.cols,
        rows: source.rows,
        historyLines: source.historyLines,
      });

      // Wait for recovery to register this session before sending the end request.
      await expect
        .poll(
          (): Promise<Reply> =>
            recorder.request({
              type: "snapshot",
              id: "check-admission",
              sessionId,
              historyGap: true,
              options: {},
            }),
          { timeout: readinessTimeoutMs },
        )
        .toMatchObject({ reply: { outcome: "succeeded" } });

      const end: RecorderRequest = { type: "end", id: "end", sessionId };

      recorder.child.stdin.end(JSON.stringify(end) + "\n");

      await expect
        .poll((): number | null => recorder.child.exitCode, {
          timeout: limits.interactionTimeout,
        })
        .toBe(0);

      await recorder.closed;

      expect(await recovery).toMatchObject({
        reply: { outcome: "failed", error: { code: "timeout" } },
      });

      expect(recorder.messages).toContainEqual(
        expect.objectContaining({
          type: "reply",
          reply: expect.objectContaining({
            id: end.id,
            outcome: "failed",
            error: expect.objectContaining({ code: "timeout" }),
          }),
        }),
      );
    } finally {
      process.kill(serverPid, "SIGCONT");
    }
  },
  recorderTestTimeoutMs,
);

test.skipIf(process.platform === "win32")(
  "recorder shutdown reports a recording fault when tmux stops responding and leaves the pane alive",
  async (): Promise<void> => {
    const recorder: RunningRecorder = await startRecorderWithLargeScreens([]);

    const options: CreateRequest = await recorder.prepareSource(
      "stalled",
      nodeCommand("process.stdin.resume()"),
    );

    expect(await recorder.request({ ...options, id: "create-stalled" })).toMatchObject({
      reply: { outcome: "succeeded" },
    });

    const serverPid: number = Number(
      await tmux(options.socket, ["display-message", "-p", "#{pid}"]),
    );

    expect(serverPid).toBeGreaterThan(0);
    process.kill(serverPid, "SIGSTOP");

    try {
      recorder.child.stdin.end();

      await expect
        .poll((): number | null => recorder.child.exitCode, { timeout: shutdownTimeoutMs })
        .toBe(0);
    } finally {
      process.kill(serverPid, "SIGCONT");
    }

    await recorder.closed;

    expect(recorder.messages).toContainEqual(
      expect.objectContaining({
        type: "fault",
        sessionId: options.sessionId,
        error: expect.objectContaining({
          code: "recording_unavailable",
          message: expect.stringContaining("timed out"),
        }),
      }),
    );

    expect(
      recorder.messages.some((message: RecorderMessage): boolean => message.type === "ended"),
    ).toBe(false);

    expect((await tmux(options.socket, ["display-message", "-p", "#{pane_dead}"])).trim()).toBe(
      "0",
    );
  },
  recorderTestTimeoutMs,
);

test(
  "recorder shutdown reports failure and exits when reading never resumes",
  async (): Promise<void> => {
    const recorder: RunningRecorder = await startRecorderWithLargeScreens([singleProgram]);

    await pauseOutputAndWaitForNaturalExits(recorder);
    requestRecorderStop(recorder.child);

    await expect
      .poll((): number | null => recorder.child.exitCode, { timeout: shutdownTimeoutMs })
      .toBe(1);

    recorder.child.stdout.resume();
    await recorder.closed;
    expect(recorder.stderr()).toContain("Could not deliver terminal recorder output: timed out");
  },
  recorderTestTimeoutMs,
);

test.each([
  { reading: "normally", pauseMs: 0 },
  { reading: "after a 3.5-second pipe pause", pauseMs: pipePauseMs },
])(
  "the real recorder delivers several full end events $reading and keeps live input usable",
  async ({ pauseMs }) => {
    const { child, messages, large, request, prepareSource, stderr }: RunningRecorder =
      await startRecorderWithLargeScreens([
        ...naturalPrograms,
        { sessionId: "large-3", marker: "LAST-3", naturalExitCode: null },
      ]);

    const other: CreateRequest = await prepareSource(
      "other",
      nodeCommand(`
    process.stdout.write("OTHER READY");
    process.stdin.on("data", chunk => process.stdout.write("INPUT:" + chunk));
    process.stdin.resume();
    setInterval(() => {}, 60000);
  `),
    );

    expect(await request({ ...other, id: "create-other" })).toMatchObject({
      reply: { outcome: "succeeded" },
    });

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

    const during: CreateRequest = await prepareSource(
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
      expect(child.exitCode, stderr()).toBeNull();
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

    const later: CreateRequest[] = await Promise.all(
      ["later-1", "later-2"].map((sessionId) =>
        prepareSource(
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

    expect(child.exitCode, stderr()).toBeNull();
  },
  recorderTestTimeoutMs,
);
