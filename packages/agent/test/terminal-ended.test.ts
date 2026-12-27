import type { PathLike, RmOptions } from "node:fs";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import * as filesystem from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { assert, expect, onTestFinished, test, TestRunner, vi, type MockInstance } from "vitest";
import {
  AppError,
  errorReply,
  limits,
  record,
  string,
  type Reply,
  type RpcResult,
  type Session,
  type SnapshotResult,
} from "@kiteline/shared/protocol";
import {
  apiError,
  unconfirmedTerminalCreation,
  type ApiError,
} from "@kiteline/shared/protocol/client";
import { recorderStartupCheckFailed, type RecorderMessage } from "@kiteline/shared/protocol/ipc";
import { sessionFiles, tmux, tmuxServerMissing } from "@kiteline/shared/terminal/node";
import * as terminalNode from "@kiteline/shared/terminal/node";
import { powershellQuote, shellQuote } from "@kiteline/shared/template";
import { Agent } from "../src/agent.js";
import { agentLimits } from "../src/limits.js";
import { LocalServer } from "../src/local.js";
import { Sessions } from "../src/terminal/sessions.js";
import { TtyBridge } from "../src/terminal/tty.js";
import { testConfig } from "./support/config.js";
import {
  controlProcessPid,
  observeProcess,
  readConsoleProcessIds,
  readWindowsPid,
} from "./support/control-process.js";
import { RecorderPipes, type RecorderPacket } from "./support/recorder-pipes.js";
import {
  finishingNodeCommand,
  terminalDirectory,
  removeTerminalDirectory,
  terminalShell,
} from "../../terminal-recorder/test/support/terminal.js";

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
}));

const transport = vi.hoisted(
  (): {
    pipes?: RecorderPipes;
    failedSocket?: string;
    exitBeforeTermination?: { socket: string; command: string; fail: boolean };
  } => ({}),
);

const terminationFailure = [
  "-e",
  'process.stderr.write("Controlled terminal termination transport failure\\n"); process.exit(23)',
];

vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();

  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const command = args[1];
      const exit = transport.exitBeforeTermination;

      if (
        exit &&
        Array.isArray(command) &&
        command.includes(exit.socket) &&
        command.includes("kill-server")
      ) {
        return actual.spawn(
          process.execPath,
          [
            resolve(import.meta.dirname, "support/terminate-after-exit.mjs"),
            JSON.stringify({ ...exit, binary: args[0], arguments: command }),
          ],
          args[2],
        );
      }

      if (
        transport.failedSocket &&
        Array.isArray(command) &&
        command.includes(transport.failedSocket) &&
        command.includes("kill-server")
      ) {
        return actual.spawn(process.execPath, terminationFailure, args[2]);
      }

      const child = actual.spawn(...args);

      if (Array.isArray(command) && command[0]?.endsWith("/terminal-recorder/dist/main.js")) {
        if (!child.stdin || !child.stdout || !transport.pipes) {
          throw new Error("Expected the recorder process pipes");
        }

        Object.defineProperty(child, "stdin", { value: transport.pipes.wrapInput(child.stdin) });
        Object.defineProperty(child, "stdout", { value: transport.pipes.wrapOutput(child.stdout) });
      }

      return child;
    },
  };
});

vi.mock("@kiteline/shared/windows/job", async (original) => {
  const actual = await original<typeof import("@kiteline/shared/windows/job")>();

  return {
    ...actual,
    spawnJob: async (...args: Parameters<typeof actual.spawnJob>) => {
      const exit = transport.exitBeforeTermination;

      if (
        exit &&
        args[1].includes(exit.socket.replaceAll("\\", "/")) &&
        args[1].includes("kill-server")
      ) {
        return actual.spawnJob(
          process.execPath,
          [
            resolve(import.meta.dirname, "support/terminate-after-exit.mjs"),
            JSON.stringify({ ...exit, binary: args[0], arguments: args[1] }),
          ],
          args[2],
        );
      }

      if (
        transport.failedSocket &&
        args[1].includes(transport.failedSocket.replaceAll("\\", "/")) &&
        args[1].includes("kill-server")
      ) {
        return actual.spawnJob(process.execPath, terminationFailure, args[2]);
      }

      const pipes: RecorderPipes | undefined = transport.pipes;
      const job = await actual.spawnJob(...args);

      if (args[1][0]?.replaceAll("\\", "/").endsWith("/terminal-recorder/dist/main.js")) {
        if (!job.stdin || !job.stdout || !pipes) {
          throw new Error("Expected the recorder Job pipes");
        }

        Object.defineProperty(job, "stdin", { value: pipes.wrapInput(job.stdin) });
        Object.defineProperty(job, "stdout", { value: pipes.wrapOutput(job.stdout) });
      }

      return job;
    },
  };
});

const polling = { timeout: 10000, interval: 20 };

interface Target {
  workspaceId: string;
  sessionId: string;
}

interface Fixture {
  agent: Agent;
  workspaceId: string;
  directory: string;
  signal: AbortSignal;
  pipes: RecorderPipes;
}

function packetEvent(): {
  received: Promise<RecorderPacket>;
  receive(packet: RecorderPacket): void;
} {
  let receive!: (packet: RecorderPacket) => void;
  const received = new Promise<RecorderPacket>((resolve) => (receive = resolve));

  return { received, receive };
}

function gate(): { waiting: Promise<void>; release(): void } {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => (release = resolve));

  return { waiting, release };
}

async function fixture(): Promise<Fixture> {
  const signal: AbortSignal | undefined = TestRunner.getCurrentTest()?.context.signal;

  assert.isDefined(signal);

  const directory = await terminalDirectory();
  const runDir = join(directory, "run");

  await mkdir(runDir);

  // A timed-out fixture must not claim the next test's recorder pipes.
  if (signal.aborted) {
    await removeTerminalDirectory(directory);
    signal.throwIfAborted();
  }

  const pipes = new RecorderPipes();

  transport.pipes = pipes;

  const agent = new Agent(testConfig(directory, { runDir, shell: terminalShell }), {
    deviceId: "ended-test",
    deviceToken: "local",
    server: "https://localhost",
  });

  onTestFinished(async () => {
    transport.pipes = undefined;
    transport.failedSocket = undefined;
    transport.exitBeforeTermination = undefined;
    pipes.release();
    try {
      await agent.close();
    } finally {
      await removeTerminalDirectory(directory);
    }
  });

  const workspace = await agent.metadata.add(directory);

  return {
    agent,
    workspaceId: workspace.id,
    directory,
    signal,
    pipes,
  };
}

function endingCommand(code: number, status = ""): string {
  return finishingNodeCommand(
    `
    const fs = require("node:fs");
    const [exitCode, encodedStatus = ""] = process.argv.slice(1);
    const status = Buffer.from(encodedStatus, "base64").toString();
    fs.writeFileSync("ready", "ready");
    const timer = setInterval(() => {
      if (!fs.existsSync("go")) return;
      clearInterval(timer);
      process.stdout.write(status + "\\x1b[31mLAST-中文\\x1b[0m", () => process.exit(Number(exitCode)));
    }, 10);
  `,
    [String(code), Buffer.from(status).toString("base64")],
  );
}

async function createEnding(context: Fixture, status = ""): Promise<Target> {
  const session = await context.agent.sessions.create(
    { workspaceId: context.workspaceId, command: endingCommand(7, status) },
    context.signal,
  );

  await expect
    .poll(() => readFile(join(context.directory, "ready"), "utf8"), polling)
    .toBe("ready");

  return { workspaceId: context.workspaceId, sessionId: session.id };
}

function holdEnd(
  pipes: RecorderPipes,
  sessionId: string,
): {
  received: Promise<RecorderPacket>;
  queued: RecorderPacket[];
  deliverEnd(): void;
  release(): void;
} {
  const ended = packetEvent();
  const queued: RecorderPacket[] = [];
  let holding = false;

  pipes.output = (packet): void => {
    if (holding) {
      queued.push(packet);
    } else if (packet.type === "ended" && packet.sessionId === sessionId) {
      holding = true;
      queued.push(packet);
      ended.receive(packet);
    } else {
      packet.forward();
    }
  };

  return {
    received: ended.received,
    queued,
    deliverEnd: (): void => {
      queued.shift()?.forward();
    },
    release: (): void => {
      pipes.output = undefined;
      holding = false;
      for (const packet of queued.splice(0)) {
        packet.forward();
      }
    },
  };
}

function holdReply(pipes: RecorderPipes, requestType: string): Promise<RecorderPacket> {
  const reply = packetEvent();

  pipes.output = (packet): void => {
    if (packet.type === "reply" && packet.requestType === requestType) {
      reply.receive(packet);
    } else {
      packet.forward();
    }
  };

  return reply.received;
}

function holdCreateRequest(pipes: RecorderPipes): Promise<RecorderPacket> {
  const request: ReturnType<typeof packetEvent> = packetEvent();

  pipes.input = (packet: RecorderPacket): void => {
    if (packet.type === "create") {
      request.receive(packet);
    } else {
      packet.forward();
    }
  };

  return request.received;
}

function observeEndRequest(pipes: RecorderPipes, sessionId: string): Promise<RecorderPacket> {
  const requested = packetEvent();

  pipes.input = (packet): void => {
    if (packet.type === "end" && packet.sessionId === sessionId) {
      requested.receive(packet);
    }

    packet.forward();
  };

  return requested.received;
}

function failedReply(
  packet: RecorderPacket,
  code: string,
  message: string,
): Record<string, unknown> {
  const reply = record(packet.value.reply);

  return { type: "reply", reply: { id: reply.id, outcome: "failed", error: { code, message } } };
}

function recorderPid(agent: Agent): number {
  const pid = agent.sessions.recorder.pid;

  if (pid === undefined) {
    throw new Error("Expected the live recorder process");
  }

  return pid;
}

async function unavailable(context: Fixture, target: Target): Promise<void> {
  await expect
    .poll(
      () =>
        context.agent.sessions.list().sessions.find((session) => session.id === target.sessionId)
          ?.webStatus,
      polling,
    )
    .toBe("unavailable");
}

async function fillRecorderBacklog(context: Fixture, target: Target): Promise<() => Promise<void>> {
  const resume = context.pipes.pauseInput();

  context.pipes.input = (packet): void => {
    if (packet.type === "redraw") {
      packet.discard();
    } else {
      packet.forward();
    }
  };

  try {
    for (;;) {
      context.agent.sessions.recorder.send({
        type: "redraw",
        id: "fill-backlog",
        sessionId: target.sessionId,
      });
    }
  } catch (error) {
    if (error instanceof AppError && error.code === "limit_exceeded") {
      return resume;
    }

    await resume();
    throw error;
  }
}

const cancellationPhases = ["before delivery", "behind a full pipe", "after permission"] as const;

test.each(cancellationPhases)(
  "a terminal send cancelled %s only reaches tmux if the agent already wrote permission",
  async (phase: (typeof cancellationPhases)[number]): Promise<void> => {
    const context: Fixture = await fixture();
    const { agent, pipes } = context;
    const target: Target = await createEnding(context);
    const controller: AbortController = new AbortController();
    const original: ReturnType<typeof packetEvent> = packetEvent();
    const decision: ReturnType<typeof packetEvent> = packetEvent();
    const ready: ReturnType<typeof packetEvent> = packetEvent();

    pipes.input = (packet: RecorderPacket): void => {
      if (phase === "before delivery" && packet.type === "session.send") {
        original.receive(packet);
      } else if (packet.type === "inputDecision") {
        decision.receive(packet);
      } else {
        packet.forward();
      }
    };

    pipes.output = (packet: RecorderPacket): void => {
      if (packet.type === "inputReady") {
        ready.receive(packet);
      } else {
        packet.forward();
      }
    };

    const sending: Promise<Reply> = agent.sessions
      .send({ ...target, input: { type: "text", text: "queued", enter: true } }, controller.signal)
      .then(
        (result: RpcResult<"sessions.send">): Reply => ({
          id: "send",
          outcome: "succeeded",
          result,
        }),
        (error: unknown): Reply => errorReply("send", error),
      );

    const cancelled: AppError = new AppError("cancelled", "Control connection interrupted");

    if (phase === "before delivery") {
      const request: RecorderPacket = await original.received;

      controller.abort(cancelled);
      const rejection: RecorderPacket = await decision.received;

      // Deliver the two pipe writes separately, with a full recorder turn in between.
      request.forward();
      (await ready.received).forward();
      rejection.forward();
    } else if (phase === "behind a full pipe") {
      const permissionRequest: RecorderPacket = await ready.received;
      const resume: () => Promise<void> = await fillRecorderBacklog(context, target);

      try {
        permissionRequest.forward();
        controller.abort(cancelled);
      } finally {
        await resume();
      }
    } else {
      (await ready.received).forward();
      const permission: RecorderPacket = await decision.received;

      controller.abort(cancelled);
      permission.forward();
    }

    if (phase === "after permission") {
      expect(await sending).toMatchObject({
        outcome: "succeeded",
        result: { input: { inputSeq: 1 } },
      });
    } else {
      expect(await sending).toMatchObject({ outcome: "failed", error: { code: "cancelled" } });
    }

    pipes.release();

    const marker: RpcResult<"sessions.send"> = await agent.sessions.send({
      ...target,
      input: { type: "text", text: "next" },
    });

    expect(marker.input.inputSeq).toBe(phase === "after permission" ? 2 : 1);
  },
);

test("pending and late observations share the natural result before directory cleanup and preserve attrs", async () => {
  const context = await fixture();
  const { agent, pipes, directory } = context;
  const target = await createEnding(context);
  const directoryGate = gate();
  const removing = gate();
  const actualRemove = filesystem.rm;

  // Directory removal is the I/O boundary whose independence from result delivery is under test.
  const removeSpy = vi.spyOn(filesystem, "rm").mockImplementation(async (...args) => {
    if (args[0] === join(directory, "run", target.sessionId)) {
      removing.release();
      await directoryGate.waiting;
    }

    return actualRemove(...args);
  });

  const snapshotReply = holdReply(pipes, "snapshot");
  const inflight = agent.sessions.snapshot({ ...target, attrs: true });
  const heldSnapshot = await snapshotReply;

  pipes.output = undefined;

  const waiting = agent.sessions.wait({
    ...target,
    mode: "exit",
    timeoutMs: 10000,
  });

  try {
    await writeFile(join(directory, "go"), "go");
    await removing.waiting;
    const pending = await waiting;

    expect(pending).toMatchObject({ reason: "ended", exitCode: 7, explicit: false });
    const during = await agent.sessions.snapshot({ ...target, attrs: true, tail: 10 });

    expect(during).toMatchObject({
      snapshot: {
        screenOmitted: 0,
        position: { epoch: expect.any(String), seq: expect.any(Number) },
      },
    });

    expect(JSON.stringify(during)).toContain("LAST-中文");
    expect(JSON.stringify(during)).toContain('"palette":1');
    expect(during).not.toHaveProperty("snapshot.tail");
    heldSnapshot.forward();
    expect(await inflight).toEqual(during);
    expect(await agent.sessions.wait({ ...target, tail: 0 })).toEqual(pending);

    await expect(
      Promise.resolve().then(() => agent.sessions.snapshot({ ...target, tail: -1 })),
    ).rejects.toMatchObject({ code: "invalid_argument" });

    await expect(
      Promise.resolve().then(() => agent.sessions.snapshot({ ...target, workspaceId: "wrong" })),
    ).rejects.toMatchObject({ code: "not_found" });

    await expect(agent.sessions.end(target)).rejects.toMatchObject({ code: "not_found" });

    await expect(
      Promise.resolve().then(() =>
        agent.sessions.send({ ...target, input: { type: "text", text: "x" } }),
      ),
    ).rejects.toMatchObject({ code: "not_found" });

    expect(() => agent.sessions.recover(target)).toThrowError(
      expect.objectContaining({ code: "not_found" }),
    );
  } finally {
    directoryGate.release();
    removeSpy.mockRestore();
  }
});

test("an end event received before its acknowledgement settles reads without waiting for removal", async () => {
  const context = await fixture();
  const target = await createEnding(context);
  const held = holdEnd(context.pipes, target.sessionId);

  await writeFile(join(context.directory, "go"), "go");
  const packet = await held.received;
  const endRequested = packetEvent();

  context.pipes.input = (request): void => {
    if (request.type === "end") {
      endRequested.receive(request);
    }

    request.forward();
  };

  let completed = false;

  const ending = context.agent.sessions.end(target).then(() => {
    completed = true;
  });

  await endRequested.received;
  await expect.poll(() => held.queued.length, polling).toBeGreaterThan(1);
  const snapshot = context.agent.sessions.snapshot({ ...target, attrs: true });
  const waiting = context.agent.sessions.wait({ ...target, attrs: true });

  held.deliverEnd();
  expect(await snapshot).toEqual(packet.value.result);
  expect(await waiting).toEqual(packet.value.result);
  expect(completed).toBe(false);

  expect(context.agent.sessions.list().sessions.map((session) => session.id)).toContain(
    target.sessionId,
  );

  held.release();
  await ending;

  expect(await context.agent.sessions.wait({ ...target, attrs: true })).toEqual(
    packet.value.result,
  );
});

test("a failed in-flight read receives the real end before its cleanup acknowledgement", async () => {
  const context = await fixture();
  const target = await createEnding(context);
  const snapshotReply = holdReply(context.pipes, "snapshot");
  const observing = context.agent.sessions.snapshot({ ...target, attrs: true });
  const snapshot = await snapshotReply;
  const held = holdEnd(context.pipes, target.sessionId);

  await writeFile(join(context.directory, "go"), "go");
  const ended = await held.received;
  let completed = false;

  const ending = context.agent.sessions.end(target).then(() => {
    completed = true;
  });

  await expect.poll(() => held.queued.length, polling).toBeGreaterThan(1);
  snapshot.forward(failedReply(snapshot, "recording_unavailable", "Read lost its recording"));
  await new Promise<void>(setImmediate);
  held.deliverEnd();
  expect(await observing).toEqual(ended.value.result);
  expect(completed).toBe(false);
  held.release();
  await ending;
});

test.each(["snapshot cancellation", "wait cancellation", "wait timeout"] as const)(
  "a bounded %s releases its observation without discarding the delayed real end",
  async (boundary) => {
    const context = await fixture();
    const target = await createEnding(context);
    const held = holdEnd(context.pipes, target.sessionId);

    await writeFile(join(context.directory, "go"), "go");
    const ended = await held.received;
    const ending = context.agent.sessions.end(target);

    await expect.poll(() => held.queued.length, polling).toBeGreaterThan(1);
    const controller = new AbortController();
    const cancelled = new AppError("cancelled", "Caller cancelled its observation");

    const observing =
      boundary === "snapshot cancellation"
        ? context.agent.sessions.snapshot({ ...target }, controller.signal)
        : context.agent.sessions.wait(
            { ...target, timeoutMs: boundary === "wait timeout" ? 50 : 10000 },
            controller.signal,
          );

    if (boundary === "wait timeout") {
      await expect(observing).rejects.toMatchObject({ code: "recording_unavailable" });
    } else {
      const rejected = expect(observing).rejects.toBe(cancelled);

      controller.abort(cancelled);
      await rejected;
    }

    const snapshot = context.agent.sessions.snapshot({ ...target, attrs: true });
    const waiting = context.agent.sessions.wait({ ...target, attrs: true });

    held.deliverEnd();
    expect(await snapshot).toEqual(ended.value.result);
    expect(await waiting).toEqual(ended.value.result);

    expect(
      await context.agent.sessions.snapshot({ ...target, attrs: true }, controller.signal),
    ).toEqual(ended.value.result);

    expect(
      await context.agent.sessions.wait({ ...target, attrs: true }, controller.signal),
    ).toEqual(ended.value.result);

    held.release();
    await ending;
  },
);

test("a healthy recorder wait returns its timeout screen at the original deadline", async () => {
  const context = await fixture();
  const target = await createEnding(context);
  const before = await context.agent.sessions.snapshot({ ...target });

  if (before.reason !== "full") {
    throw new Error("Expected the running terminal screen");
  }

  expect(
    await context.agent.sessions.wait({
      ...target,
      mode: "attention",
      after: before.position,
      timeoutMs: 50,
    }),
  ).toMatchObject({ reason: "timeout", snapshot: { rows: 24, cols: 80 } });
});

test.each(["deadline", "cancellation"] as const)(
  "a real read started before ending respects its %s and retains the delayed end",
  async (boundary) => {
    const context = await fixture();
    const target = await createEnding(context);
    const controller = new AbortController();
    const cancelled = new AppError("cancelled", "Caller cancelled an inflight read");
    const waitRequested = packetEvent();
    const readDeadlineMs: number = 1_000;
    const timeoutMs: number = boundary === "cancellation" ? polling.timeout : readDeadlineMs;

    context.pipes.input = (packet): void => {
      if (packet.type === "wait") {
        waitRequested.receive(packet);
      }

      packet.forward();
    };

    const observing = context.agent.sessions.wait(
      { ...target, mode: "exit", timeoutMs },
      controller.signal,
    );

    const failed = observing.catch((error: unknown) => error);

    await waitRequested.received;
    const held = holdEnd(context.pipes, target.sessionId);

    await writeFile(join(context.directory, "go"), "go");
    const ended = await held.received;
    const endRequested = observeEndRequest(context.pipes, target.sessionId);
    const ending = context.agent.sessions.end(target);

    await endRequested;
    if (boundary === "cancellation") {
      controller.abort(cancelled);
    } else {
      await expect.poll(() => held.queued.length, polling).toBeGreaterThan(1);
    }

    if (boundary === "deadline") {
      expect(await failed).toMatchObject({ code: "recording_unavailable" });
    } else {
      expect(await failed).toBe(cancelled);
    }

    expect(context.agent.sessions.list().sessions.map((session) => session.id)).toContain(
      target.sessionId,
    );

    held.deliverEnd();

    expect(await context.agent.sessions.snapshot({ ...target, attrs: true })).toEqual(
      ended.value.result,
    );

    held.release();
    await ending;
  },
);

test.each(["exit", "contains"] as const)(
  "a real local %s wait respects its budget without cancelling the delayed end",
  async (mode) => {
    const context = await fixture();
    const { agent, workspaceId, directory, pipes } = context;
    const target = await createEnding(context);
    const held = holdEnd(pipes, target.sessionId);

    await writeFile(join(directory, "go"), "go");
    const ended = await held.received;
    let completed = false;

    const ending = agent.sessions.end(target).then(() => {
      completed = true;
    });

    await expect.poll(() => held.queued.length, polling).toBeGreaterThan(1);

    const local = new LocalServer(agent.config, (method, params, signal) =>
      agent.dispatch(method, params, signal),
    );

    await local.start();
    try {
      const main = resolve("packages/agent/dist/main.js");
      const bin = join(directory, "bin");

      await mkdir(bin);
      if (process.platform === "win32") {
        await writeFile(
          join(bin, "kiteline-agent.ps1"),
          `& ${powershellQuote(process.execPath)} ${powershellQuote(main)} @args\nexit $LASTEXITCODE\n`,
        );
      } else {
        await writeFile(
          join(bin, "kiteline-agent"),
          `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(main)} "$@"\n`,
          { mode: 0o755 },
        );
      }

      const env = {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        KITELINE_AGENT_HOME: directory,
        KITELINE_AGENT_RUN_DIR: agent.config.runDir,
        KITELINE_WORKSPACE_ID: undefined,
        KITELINE_SESSION_ID: undefined,
      };

      const execute = promisify(execFile);

      const args = [
        main,
        "terminal",
        "wait",
        "--workspace",
        workspaceId,
        "--session",
        target.sessionId,
        "--timeout-ms",
        "1000",
        "--tail",
        "2",
        "--attrs",
        "--json",
        ...(mode === "contains" ? ["--contains", "LAST-中文"] : []),
      ];

      const failed = await execute(process.execPath, args, { env, timeout: 10000 }).catch(
        (error: unknown) => {
          if (
            !(error instanceof Error) ||
            !("stdout" in error) ||
            typeof error.stdout !== "string"
          ) {
            throw error;
          }

          return error;
        },
      );

      expect(failed).toMatchObject({ code: 1 });
      if (typeof failed.stdout !== "string") {
        throw new Error("Expected CLI failure output");
      }

      const failure = record(JSON.parse(failed.stdout));

      expect(failure).toMatchObject({
        outcome: "failed",
        error: { code: mode === "exit" ? "recording_unavailable" : "timeout" },
      });

      expect(completed).toBe(false);
      held.deliverEnd();
      const continuation: unknown = failure.verification;

      if (typeof continuation !== "string") {
        throw new Error("Expected a verification command");
      }

      for (const option of ["--timeout-ms 1000", "--tail 2", "--attrs", "--json"]) {
        expect(continuation).toContain(option);
      }

      if (mode === "contains") {
        expect(continuation).toContain("--contains");
        expect(continuation).toContain("LAST-中文");
      }

      const continued: { stdout: string } =
        process.platform === "win32"
          ? await execute(
              "powershell.exe",
              ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", continuation],
              { env, timeout: 10000 },
            )
          : await execute("/bin/sh", ["-c", continuation], { env, timeout: 10000 });

      expect(JSON.parse(continued.stdout)).toMatchObject({
        outcome: "succeeded",
        result: ended.value.result,
      });

      expect(completed).toBe(false);
      held.release();
      await ending;
    } finally {
      held.release();
      await local.close();
    }
  },
  20000,
);

test("a confirmed short creation keeps its ID when ended precedes the create callback", async () => {
  const context = await fixture();
  const createReply = holdReply(context.pipes, "create");

  const creating = context.agent.sessions.create(
    { workspaceId: context.workspaceId, command: "echo FAST; exit 7" },
    context.signal,
  );

  const reply = await createReply;
  const sessionId = reply.sessionId;

  if (!sessionId) {
    throw new Error("Expected the created session identity");
  }

  const target = { workspaceId: context.workspaceId, sessionId };

  await expect
    .poll(() => context.agent.sessions.snapshot(target), polling)
    .toMatchObject({ reason: "ended", exitCode: 7 });

  reply.forward();
  const session = await creating;

  expect(session.id).toBe(sessionId);
  expect(session.id).toMatch(/^[a-f0-9]+$/);
  expect(JSON.stringify(await context.agent.sessions.snapshot(target))).toContain("FAST");
});

test("a report remains visible when its reply is delivered after natural termination", async () => {
  const context = await fixture();
  const target = await createEnding(context, "\x1b]7501;state=done:msg=TUFUQ0hFRCBSRUNFSVBU\x07");
  const before = await context.agent.sessions.snapshot({ ...target });

  if (before.reason !== "full") {
    throw new Error("Expected the live terminal");
  }

  const matchedReply = holdReply(context.pipes, "wait");

  const waiting = context.agent.sessions.wait({
    ...target,
    mode: "attention",
    after: before.position,
    timeoutMs: 10000,
  });

  await writeFile(join(context.directory, "go"), "go");
  const reply = await matchedReply;
  const result = record(record(reply.value.reply).result);

  expect(result).toMatchObject({
    reason: "report",
    record: { state: "done", msg: "MATCHED RECEIPT" },
  });

  await expect.poll(() => context.agent.sessions.list().sessions, polling).toEqual([]);
  const ended = await context.agent.sessions.snapshot({ ...target });

  expect(ended).toMatchObject({ reason: "ended", exitCode: 7 });
  reply.forward();
  expect(await waiting).toEqual(result);
  expect(await context.agent.sessions.wait({ ...target })).toEqual(ended);
});

test.each([
  { state: "working", description: "resumed work" },
  { state: "done", description: "completion" },
  { state: "error", description: "failure" },
])("exit keeps $description in place of a withdrawn question", async ({ state }): Promise<void> => {
  const context = await fixture();

  const target = await createEnding(
    context,
    `\x1b]7501;state=blocked\x07\x1b]7501;state=${state}\x07`,
  );

  await writeFile(join(context.directory, "go"), "go");
  const sessions = context.agent.sessions;

  await expect
    .poll(() => sessions.list().ended, polling)
    .toMatchObject([{ id: target.sessionId, exitCode: 7, status: { state, programId: "" } }]);

  expect(sessions.list().ended.at(0)?.lastNotice).toBeUndefined();
});

test("an ended indication without a complete result reports recording unavailable", async () => {
  const context = await fixture();
  const target = await createEnding(context);
  const waitingReply = holdReply(context.pipes, "wait");
  const waiting = context.agent.sessions.wait({ ...target, timeoutMs: 50 });

  const rejected = expect(waiting).rejects.toMatchObject({
    code: "recording_unavailable",
    message: "Terminal end result is unavailable",
  });

  const reply = await waitingReply;

  reply.forward({
    type: "reply",
    reply: { id: record(reply.value.reply).id, outcome: "succeeded", result: { reason: "ended" } },
  });

  await rejected;
});

test.each(["removed", "failed"] as const)(
  "the confirmed result is readable before directory cleanup is %s",
  async (outcome) => {
    const context = await fixture();

    const session = await context.agent.sessions.create(
      { workspaceId: context.workspaceId },
      context.signal,
    );

    const target = { workspaceId: context.workspaceId, sessionId: session.id };

    process.kill(recorderPid(context.agent), "SIGKILL");
    await unavailable(context, target);
    const directoryGate = gate();
    const removing = gate();
    const failure = new Error("Directory cleanup failed");
    const actualRemove = filesystem.rm;

    const removeSpy = vi.spyOn(filesystem, "rm").mockImplementation(async (...args) => {
      if (args[0] === join(context.directory, "run", session.id)) {
        removing.release();
        await directoryGate.waiting;
        if (outcome === "failed") {
          throw failure;
        }
      }

      return actualRemove(...args);
    });

    let completed = false;

    const ending = context.agent.sessions.end(target).finally(() => {
      completed = true;
    });

    const ended =
      outcome === "failed"
        ? expect(ending).rejects.toBe(failure)
        : expect(ending).resolves.toEqual({ ended: true });

    try {
      await removing.waiting;
      const result = await context.agent.sessions.snapshot(target);

      expect(result).toMatchObject({ reason: "ended", explicit: true, exitCode: null });
      expect(await context.agent.sessions.wait(target)).toEqual(result);
      expect(completed).toBe(false);
      directoryGate.release();
      await ended;
      expect(await context.agent.sessions.snapshot(target)).toEqual(result);
    } finally {
      directoryGate.release();
      removeSpy.mockRestore();
    }
  },
);

function rejectDirectoryRemovals(
  failures: ReadonlyMap<string, Error>,
  beforeFailure?: () => Promise<void>,
): void {
  const remove: typeof filesystem.rm = filesystem.rm;

  const removal: MockInstance<typeof filesystem.rm> = vi
    .spyOn(filesystem, "rm")
    .mockImplementation(async (path: PathLike, options?: RmOptions): Promise<void> => {
      const failure: Error | undefined = typeof path === "string" ? failures.get(path) : undefined;

      if (failure) {
        if (beforeFailure) {
          await beforeFailure();
        }

        throw failure;
      }

      await remove(path, options);
    });

  onTestFinished((): void => {
    removal.mockRestore();
  });
}

test("shutdown reports a directory removal already in progress after release", async (): Promise<void> => {
  const context: Fixture = await fixture();
  const sessions: Agent["sessions"] = context.agent.sessions;
  const workspaceId: string = context.workspaceId;
  const session: Session = await sessions.create({ workspaceId }, context.signal);
  const directory: string = join(context.directory, "run", session.id);
  const failure: Error = new Error("Could not remove the released terminal directory");
  const removing: ReturnType<typeof gate> = gate();
  const allowFailure: ReturnType<typeof gate> = gate();

  rejectDirectoryRemovals(new Map([[directory, failure]]), (): Promise<void> => {
    removing.release();

    return allowFailure.waiting;
  });

  const ending: Promise<void> = expect(
    sessions.end({ workspaceId, sessionId: session.id }),
  ).rejects.toBe(failure);

  try {
    await removing.waiting;
    expect(sessions.list().sessions).toEqual([]);

    const closing: Promise<void> = expect(sessions.close()).rejects.toMatchObject({
      errors: [failure],
    });

    allowFailure.release();
    await Promise.all([ending, closing]);
  } finally {
    allowFailure.release();
  }
});

test("closing reports every directory failure after releasing the registrations", async (): Promise<void> => {
  const context: Fixture = await fixture();
  const sessions: Agent["sessions"] = context.agent.sessions;
  const failures: Map<string, Error> = new Map();

  for (const name of ["first", "second"]) {
    const session: Session = await sessions.create(
      { workspaceId: context.workspaceId, name },
      context.signal,
    );

    failures.set(join(context.directory, "run", session.id), new Error(`Could not remove ${name}`));
  }

  rejectDirectoryRemovals(failures);

  await expect(sessions.close()).rejects.toMatchObject({
    errors: expect.arrayContaining([...failures.values()]),
  });

  expect(sessions.list().sessions).toEqual([]);
});

async function holdSuccessfulCreation(
  context: Fixture,
  command?: string,
): Promise<{
  creating: Promise<Session>;
  reply: RecorderPacket;
  sessionId: string;
  directory: string;
}> {
  const confirmation: Promise<RecorderPacket> = holdReply(context.pipes, "create");

  const creating: Promise<Session> = context.agent.sessions.create(
    { workspaceId: context.workspaceId, command },
    context.signal,
  );

  const reply: RecorderPacket = await confirmation;
  const sessionId: string = string(reply.sessionId);

  expect(reply.value.reply).toMatchObject({ outcome: "succeeded" });

  return { creating, reply, sessionId, directory: join(context.directory, "run", sessionId) };
}

// On POSIX the agent hands off the configuration before the recorder starts tmux.
test.skipIf(process.platform === "win32")(
  "the shared client recognizes a real startup rejection in the agent's creation reply",
  async (): Promise<void> => {
    const context: Fixture = await fixture();
    const { agent, workspaceId, pipes } = context;
    const pending: Promise<RecorderPacket> = holdCreateRequest(pipes);

    const creation: Promise<Session | Reply> = agent.sessions
      .create({ workspaceId }, context.signal)
      .catch((error: unknown): Reply => errorReply("create", error));

    const request: RecorderPacket = await pending;
    const sessionId: string = string(request.sessionId);
    const { pendingConfig } = sessionFiles(join(agent.config.runDir, sessionId));

    await filesystem.appendFile(pendingConfig, "set -g definitely-invalid-option on\n");
    request.forward();
    const reply: Session | Reply = await creation;

    if (!("outcome" in reply) || reply.outcome === "succeeded") {
      throw new Error("Expected the agent to reject the invalid tmux configuration");
    }

    expect(reply).toMatchObject({
      outcome: "unknown",
      result: { sessionId },
      error: { code: "unsupported", message: expect.stringContaining("%config-error") },
    });

    const rejection: ApiError = apiError(reply.error, reply.outcome, reply.result);
    const withoutId: ApiError = apiError(reply.error, reply.outcome);

    const timeout: ApiError = apiError(
      { ...reply.error, code: "timeout" },
      reply.outcome,
      reply.result,
    );

    expect(unconfirmedTerminalCreation(rejection)).toEqual({ sessionId, startupRejected: true });
    expect(unconfirmedTerminalCreation(withoutId)).toBeUndefined();
    expect(unconfirmedTerminalCreation(timeout)).toEqual({ sessionId, startupRejected: false });
  },
);

test.each([
  "tmux control client is missing the flow-control flag",
  "tmux configuration failed: %config-error invalid option",
])(
  "a startup rejection ends the terminal but cannot rule out program execution: %s",
  async (diagnostic: string): Promise<void> => {
    const context: Fixture = await fixture();
    const { creating, reply, sessionId, directory } = await holdSuccessfulCreation(context);
    const socket: string = join(directory, "tmux.sock");

    expect((await tmux(socket, ["display-message", "-p", "#{pane_dead}"])).trim()).toBe("0");

    reply.forward(failedReply(reply, recorderStartupCheckFailed, diagnostic));

    await expect(creating).rejects.toMatchObject({
      code: "unsupported",
      message: diagnostic,
      outcome: "unknown",
      result: { sessionId },
    });

    expect(context.agent.sessions.list().sessions).toEqual([]);
    await expect(access(directory)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(tmux(socket, ["list-panes"])).rejects.toThrow();

    expect(
      await context.agent.sessions.snapshot({ workspaceId: context.workspaceId, sessionId }),
    ).toMatchObject({ reason: "ended", exitCode: null, explicit: false });
  },
);

test.each(["during inspection", "after an unknown result"] as const)(
  "a late startup rejection %s prevents promoting the live pane",
  async (arrival: "during inspection" | "after an unknown result"): Promise<void> => {
    const context: Fixture = await fixture();
    const sessions: Agent["sessions"] = context.agent.sessions;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    onTestFinished((): void => {
      vi.useRealTimers();
    });

    const { creating, reply, sessionId } = await holdSuccessfulCreation(context);

    const rejection: ReturnType<typeof failedReply> = failedReply(
      reply,
      recorderStartupCheckFailed,
      "tmux configuration failed",
    );

    const inspect: typeof tmux = terminalNode.tmux;

    const inspection: MockInstance<typeof tmux> = vi
      .spyOn(terminalNode, "tmux")
      .mockImplementationOnce(async (...args: Parameters<typeof tmux>): Promise<string> => {
        if (arrival === "after an unknown result") {
          throw new AppError("io_error", "Inspection interrupted");
        }

        reply.forward(rejection);

        return inspect(...args);
      });

    try {
      const response: Promise<void> = expect(creating).rejects.toMatchObject({
        code: "timeout",
        outcome: "unknown",
        result: { sessionId },
        message: expect.stringContaining(
          arrival === "during inspection" ? "tmux configuration failed" : "Inspection interrupted",
        ),
      });

      await vi.advanceTimersByTimeAsync(limits.interactionTimeout);
      await response;
    } finally {
      inspection.mockRestore();
      vi.useRealTimers();
    }

    if (arrival === "after an unknown result") {
      expect(sessions.list().sessions).toMatchObject([{ id: sessionId, state: "starting" }]);
      reply.forward(rejection);
    }

    await expect.poll((): Session[] => sessions.list().sessions, polling).toEqual([]);

    expect(await sessions.snapshot({ workspaceId: context.workspaceId, sessionId })).toMatchObject({
      reason: "ended",
      explicit: false,
    });
  },
);

test("a known rejection retains an uncertain recording cleanup result after ending the server", async (): Promise<void> => {
  const context: Fixture = await fixture();
  const { creating, reply, sessionId, directory } = await holdSuccessfulCreation(context);
  const message: string = "tmux configuration failed; recording cleanup failed";

  reply.forward({
    type: "reply",
    reply: {
      id: record(reply.value.reply).id,
      outcome: "unknown",
      result: { sessionId },
      error: { code: recorderStartupCheckFailed, message },
    },
  });

  await expect(
    creating.catch((error: unknown): Reply => errorReply("create", error)),
  ).resolves.toMatchObject({
    outcome: "unknown",
    result: { sessionId },
    error: { code: "unsupported", message },
  });

  expect(context.agent.sessions.list().sessions).toEqual([]);
  await expect(access(directory)).rejects.toMatchObject({ code: "ENOENT" });
});

// Renaming the Unix socket makes the real kill fail while the original pane remains observable.
test.skipIf(process.platform === "win32")(
  "a rejected startup reports unknown and the session ID when its live pane cannot be cleaned up",
  async (): Promise<void> => {
    const context: Fixture = await fixture();
    const { creating, reply, sessionId, directory } = await holdSuccessfulCreation(context);
    const socket: string = join(directory, "tmux.sock");
    const pane: string[] = ["display-message", "-p", "#{pane_id} #{pane_pid} #{pane_dead}"];
    const before: string = await tmux(socket, pane);
    const kill: typeof terminalNode.killTerminalServer = terminalNode.killTerminalServer;

    const killFailure: MockInstance<typeof kill> = vi
      .spyOn(terminalNode, "killTerminalServer")
      .mockImplementation(async (target: string, signal: AbortSignal): ReturnType<typeof kill> => {
        if (target !== socket) {
          return kill(target, signal);
        }

        await rename(socket, socket + ".held");
        try {
          return await kill(target, signal);
        } finally {
          await rename(socket + ".held", socket);
        }
      });

    try {
      reply.forward(failedReply(reply, recorderStartupCheckFailed, "tmux configuration failed"));

      await expect(
        creating.catch((error: unknown): Reply => errorReply("create", error)),
      ).resolves.toMatchObject({
        outcome: "unknown",
        result: { sessionId },
        error: {
          code: "unsupported",
          message: expect.stringMatching(/^tmux configuration failed; terminal cleanup failed:/),
        },
      });

      expect(
        context.agent.sessions.list().sessions.map((session: Session): string => session.id),
      ).toEqual([sessionId]);

      expect(await tmux(socket, pane)).toBe(before);
    } finally {
      killFailure.mockRestore();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "closing reports the directory failure of a cancelled creation still awaiting confirmation",
  async (): Promise<void> => {
    const context: Fixture = await fixture();
    const sessions: Agent["sessions"] = context.agent.sessions;
    const controller: AbortController = new AbortController();
    const confirmation: Promise<RecorderPacket> = holdReply(context.pipes, "create");

    const creating: Promise<Session> = sessions.create(
      { workspaceId: context.workspaceId },
      controller.signal,
    );

    const reply: RecorderPacket = await confirmation;

    if (!reply.sessionId) {
      throw new Error("Expected the creation identity");
    }

    const directory: string = join(context.directory, "run", reply.sessionId);
    const failure: Error = new Error("Directory removal after cancellation failed");

    rejectDirectoryRemovals(new Map([[directory, failure]]));
    controller.abort();

    await expect(creating).rejects.toMatchObject({
      code: "cancelled",
      outcome: "unknown",
      result: { sessionId: reply.sessionId },
    });

    const closing: Promise<void> = sessions.close();

    reply.forward(failedReply(reply, recorderStartupCheckFailed, "tmux configuration failed"));
    await expect(closing).rejects.toMatchObject({ errors: [failure] });
    expect(sessions.list().sessions).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "an end waiting for recovery receives the directory failure even after registration is released",
  async (): Promise<void> => {
    const context: Fixture = await fixture();
    const target: Target = await createEnding(context);
    const sessions: Agent["sessions"] = context.agent.sessions;
    const directory: string = join(context.directory, "run", target.sessionId);
    const socket: string = join(directory, "tmux.sock");

    process.kill(recorderPid(context.agent), "SIGKILL");
    await unavailable(context, target);
    await writeFile(join(context.directory, "go"), "go");

    await expect
      .poll(async (): Promise<string> => {
        const state: string = await tmux(socket, ["display-message", "-p", "#{pane_dead}"]);

        return state.trim();
      }, polling)
      .toBe("1");

    const failure: Error = new Error("Directory cleanup during recovery failed");

    rejectDirectoryRemovals(new Map([[directory, failure]]));
    expect(sessions.recover(target)).toMatchObject({ webStatus: "unavailable" });
    await expect(sessions.end(target)).rejects.toBe(failure);
    await expect(sessions.end(target)).rejects.toMatchObject({ code: "not_found" });

    expect(await sessions.snapshot({ ...target })).toMatchObject({
      reason: "ended",
      explicit: false,
      exitCode: 7,
    });
  },
);

test.skipIf(process.platform === "win32").each(["read error", "caller cancellation"] as const)(
  "failed termination without a result preserves the %s and allows a later end",
  async (boundary) => {
    const context = await fixture();

    const session = await context.agent.sessions.create(
      { workspaceId: context.workspaceId },
      context.signal,
    );

    const target = { workspaceId: context.workspaceId, sessionId: session.id };
    const socket = join(context.directory, "run", session.id, "tmux.sock");
    const snapshotHeld = packetEvent();
    const endHeld = packetEvent();

    context.pipes.input = (packet): void => {
      if (packet.type === "snapshot") {
        snapshotHeld.receive(packet);
      } else if (packet.type === "end") {
        endHeld.receive(packet);
      } else {
        packet.forward();
      }
    };

    const controller = new AbortController();
    const cancellation = new AppError("cancelled", "Caller cancelled before termination failed");
    const observing = context.agent.sessions.snapshot(target, controller.signal);
    const observed = observing.catch((error: unknown) => error);

    await snapshotHeld.received;
    const ending = context.agent.sessions.end(target);
    const failedEnd = expect(ending).rejects.toMatchObject({ code: "command_failed" });

    await endHeld.received;
    transport.failedSocket = socket;
    if (boundary === "caller cancellation") {
      controller.abort(cancellation);
    }

    process.kill(recorderPid(context.agent), "SIGKILL");
    await failedEnd;
    if (boundary === "read error") {
      expect(await observed).toMatchObject({ code: "recording_unavailable" });
    } else {
      expect(await observed).toBe(cancellation);
    }

    expect((await tmux(socket, ["list-panes", "-F", "#{pane_dead}"])).trim()).toBe("0");
    expect(context.agent.sessions.list().sessions.map((item) => item.id)).toContain(session.id);
    transport.failedSocket = undefined;
    context.pipes.release();
    await context.agent.sessions.end(target);

    expect(await context.agent.sessions.snapshot(target)).toMatchObject({
      reason: "ended",
      explicit: true,
    });
  },
);

test("explicit end returns its final screen to pending observations without a recording fault", async () => {
  const context = await fixture();

  const session = await context.agent.sessions.create(
    { workspaceId: context.workspaceId },
    context.signal,
  );

  const target = { workspaceId: context.workspaceId, sessionId: session.id };

  const waits = Array.from({ length: 3 }, () =>
    context.agent.sessions.wait({ ...target, mode: "exit", timeoutMs: 10000 }),
  );

  await context.agent.sessions.end(target);
  const result = await context.agent.sessions.snapshot(target);

  expect(result).toMatchObject({
    reason: "ended",
    explicit: true,
    exitCode: null,
    snapshot: { rows: 24 },
  });

  expect(result).not.toHaveProperty("snapshotError");
  for (const wait of waits) {
    expect(await wait).toEqual(result);
  }
});

test("recorder death leaves a live session unavailable until recovered or explicitly ended", async () => {
  const context = await fixture();

  const session = await context.agent.sessions.create(
    { workspaceId: context.workspaceId },
    context.signal,
  );

  const target = { workspaceId: context.workspaceId, sessionId: session.id };
  const originalPid = recorderPid(context.agent);

  process.kill(originalPid, "SIGKILL");
  await unavailable(context, target);

  await expect(
    Promise.resolve().then(() => context.agent.sessions.snapshot(target)),
  ).rejects.toMatchObject({ code: "recording_unavailable" });

  await expect(
    context.agent.sessions.readAttachmentExit({ ...target }, context.signal),
  ).resolves.toBeNull();

  context.agent.sessions.recover(target);

  await expect
    .poll(() => context.agent.sessions.list().sessions[0]?.webStatus, polling)
    .toBe("available");

  expect(recorderPid(context.agent)).not.toBe(originalPid);

  expect(await context.agent.sessions.snapshot(target)).toMatchObject({
    reason: "full",
  });

  await context.agent.sessions.end(target);

  expect(await context.agent.sessions.snapshot(target)).toMatchObject({
    reason: "ended",
    explicit: true,
  });
});

test.each([
  ["periodic", "dead"],
  ["recover", "dead"],
  ["periodic", "missing"],
  ["recover", "missing"],
] as const)(
  "%s detects a %s pane after recorder loss",
  async (path, state) => {
    const context = await fixture();

    const session = await context.agent.sessions.create(
      { workspaceId: context.workspaceId },
      context.signal,
    );

    const target = { workspaceId: context.workspaceId, sessionId: session.id };

    process.kill(recorderPid(context.agent), "SIGKILL");
    await unavailable(context, target);
    const socket = join(context.directory, "run", session.id, "tmux.sock");

    if (state === "missing") {
      await tmux(socket, ["kill-server"]);
    } else {
      await tmux(socket, ["send-keys", "-t", "kiteline", "exit 23", "Enter"]);

      await expect
        .poll(
          async () => (await tmux(socket, ["display-message", "-p", "#{pane_dead}"])).trim(),
          polling,
        )
        .toBe("1");
    }

    if (path === "recover") {
      context.agent.sessions.recover(target);
    }

    await expect.poll(() => context.agent.sessions.list().sessions, polling).toEqual([]);

    expect(await context.agent.sessions.wait(target)).toMatchObject({
      reason: "ended",
      explicit: false,
      exitCode: state === "dead" ? 23 : null,
    });
  },
  10000,
);

test("command and shortcut are mutually exclusive before creating a session", async () => {
  const context = await fixture();

  await expect(
    context.agent.sessions.create(
      { workspaceId: context.workspaceId, command: "echo test", shortcutId: "missing" },
      context.signal,
    ),
  ).rejects.toBeInstanceOf(AppError);

  expect(context.agent.sessions.list().sessions).toEqual([]);
});

test("only the latest 64 sessions remain observable in removal order", async () => {
  const context = await fixture();
  const targetsByDirectory = new Map<string, Target>();
  const removed: Target[] = [];
  const actualRemove = filesystem.rm;

  const removeSpy = vi.spyOn(filesystem, "rm").mockImplementation(async (...args) => {
    const target = targetsByDirectory.get(String(args[0]));

    if (target) {
      removed.push(target);
    }

    return actualRemove(...args);
  });

  const create = async (workspaceId: string): Promise<Target> => {
    const session = await context.agent.sessions.create({ workspaceId }, context.signal);
    const target = { workspaceId, sessionId: session.id };

    targetsByDirectory.set(join(context.directory, "run", session.id), target);

    return target;
  };

  try {
    const otherPath = join(context.directory, "other-project");

    await mkdir(otherPath);
    const other = await context.agent.metadata.add(otherPath);
    const createdFirst = await create(other.id);

    for (let batch = 0; batch < 8; batch++) {
      const targets = await Promise.all(
        Array.from({ length: 8 }, () => create(context.workspaceId)),
      );

      await Promise.all(
        targets.map(async (target) => {
          try {
            await context.agent.sessions.end(target);
          } catch (error) {
            throw new Error(
              `Retention batch ${batch + 1} could not end session ${target.sessionId}`,
              { cause: error },
            );
          }
        }),
      );
    }

    expect(removed).toHaveLength(64);
    const oldest: Target | undefined = removed.at(0);

    if (!oldest) {
      throw new Error("Expected the first removed session");
    }

    const deletedWorkspace: string = join(context.directory, "removed-workspace");

    await mkdir(deletedWorkspace);
    const { id: workspaceId } = await context.agent.metadata.add(deletedWorkspace);

    await filesystem.rmdir(deletedWorkspace);

    await expect(context.agent.sessions.create({ workspaceId }, context.signal)).rejects.toThrow();

    expect(await context.agent.sessions.snapshot({ ...oldest })).toMatchObject({ reason: "ended" });

    try {
      await context.agent.sessions.end(createdFirst);
    } catch (error) {
      throw new Error(`Retention test could not end its first session ${createdFirst.sessionId}`, {
        cause: error,
      });
    }

    expect(removed.at(-1)).toEqual(createdFirst);
    const current = context.agent.sessions.list(context.workspaceId);

    expect(current.sessions).toEqual([]);
    expect(current.ended).toHaveLength(63);
    expect(current.ended.some((result) => result.id === oldest.sessionId)).toBe(false);

    expect(context.agent.sessions.list(other.id)).toMatchObject({
      sessions: [],
      ended: [
        {
          id: createdFirst.sessionId,
          workspaceId: other.id,
          explicit: true,
          endedAt: expect.any(Number),
        },
      ],
    });

    expect(context.agent.sessions.list().ended).toHaveLength(64);

    await expect(
      Promise.resolve().then(() => context.agent.sessions.wait({ ...oldest })),
    ).rejects.toMatchObject({ code: "not_found" });

    for (const target of removed.slice(1)) {
      expect(await context.agent.sessions.wait({ ...target })).toMatchObject({
        reason: "ended",
        explicit: true,
      });
    }
  } finally {
    removeSpy.mockRestore();
  }
}, 180000);

test("normal close settles every session and a new agent has no retained results", async () => {
  const context = await fixture();

  const sessions: Session[] = await Promise.all(
    Array.from({ length: 3 }, () =>
      context.agent.sessions.create({ workspaceId: context.workspaceId }, context.signal),
    ),
  );

  await context.agent.close();
  expect(context.agent.sessions.list().sessions).toEqual([]);
  for (const session of sessions) {
    const target = { workspaceId: context.workspaceId, sessionId: session.id };

    expect(await context.agent.sessions.snapshot(target)).toMatchObject({
      reason: "ended",
      explicit: true,
    });

    await expect(
      tmux(join(context.directory, "run", session.id, "tmux.sock"), ["list-panes"]),
    ).rejects.toThrow();
  }

  const restarted = new Agent(
    testConfig(context.directory, { runDir: join(context.directory, "run"), shell: terminalShell }),
    { deviceId: "ended-restart", deviceToken: "local", server: "https://localhost" },
  );

  try {
    await expect(
      Promise.resolve().then(() =>
        restarted.sessions.snapshot({
          workspaceId: context.workspaceId,
          sessionId: sessions[0]!.id,
        }),
      ),
    ).rejects.toMatchObject({ code: "not_found" });
  } finally {
    await restarted.close();
  }
});

test("periodic cleanup preserves a delayed final screen after recovery confirmation is lost", async () => {
  const context = await fixture();
  const confirmation = holdReply(context.pipes, "create");

  const creating = context.agent.sessions.create(
    { workspaceId: context.workspaceId, command: endingCommand(7) },
    context.signal,
  );

  const reply = await confirmation;

  reply.forward({
    type: "reply",
    reply: {
      id: record(reply.value.reply).id,
      outcome: "unknown",
      error: { code: "timeout", message: "Creation confirmation was lost" },
    },
  });

  const session = await creating;

  expect(session).toMatchObject({ state: "running", webStatus: "unavailable" });
  const target = { workspaceId: context.workspaceId, sessionId: session.id };
  const recoveryConfirmation = holdReply(context.pipes, "recover");

  context.agent.sessions.recover(target);
  const recoveryReply = await recoveryConfirmation;

  expect(recoveryReply.value).toMatchObject({ type: "reply", reply: { outcome: "succeeded" } });

  recoveryReply.forward({
    type: "reply",
    reply: {
      id: record(recoveryReply.value.reply).id,
      outcome: "unknown",
      error: { code: "timeout", message: "Recovery confirmation was lost" },
    },
  });

  await unavailable(context, target);
  const held = holdEnd(context.pipes, session.id);
  const cleanupRequested = observeEndRequest(context.pipes, session.id);

  await writeFile(join(context.directory, "go"), "go");
  const ended = await held.received;

  await cleanupRequested;
  const observing = context.agent.sessions.snapshot({ ...target, attrs: true });

  held.deliverEnd();
  expect(await observing).toEqual(ended.value.result);
  held.release();
  await expect.poll(() => context.agent.sessions.list().sessions, polling).toEqual([]);

  expect(await context.agent.sessions.snapshot({ ...target, attrs: true })).toEqual(
    ended.value.result,
  );
});

test(
  "an exiting recorder cannot invalidate creation waiting for its replacement",
  async (): Promise<void> => {
    const context: Fixture = await fixture();
    const sessions: Agent["sessions"] = context.agent.sessions;

    const original: Session = await sessions.create(
      { workspaceId: context.workspaceId },
      context.signal,
    );

    const confirmation: Promise<RecorderPacket> = holdReply(context.pipes, "snapshot");

    const snapshot: Promise<SnapshotResult> = sessions.snapshot({
      workspaceId: context.workspaceId,
      sessionId: original.id,
    });

    const previousReply: RecorderPacket = await confirmation;

    process.kill(recorderPid(context.agent), "SIGKILL");
    await expect.poll((): boolean => sessions.recorder.available, polling).toBe(false);

    const creating: Promise<Session | Reply> = sessions
      .create({ workspaceId: context.workspaceId }, context.signal)
      .catch((error: unknown): Reply => errorReply("create", error));

    await expect.poll((): Session[] => sessions.list().sessions, polling).toHaveLength(2);

    if (process.platform === "win32") {
      // Windows cancels timed-out creations, so let the replacement complete this one.
      previousReply.forward();
      await snapshot;

      expect(await creating).toMatchObject({
        state: "running",
        webStatus: "available",
      });

      return;
    }

    const nextRequest: ReturnType<typeof packetEvent> = packetEvent();

    context.pipes.input = (packet: RecorderPacket): void => {
      if (packet.type === "create") {
        nextRequest.receive(packet);
      } else {
        packet.forward();
      }
    };

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let pending: RecorderPacket;

    try {
      previousReply.forward();
      await snapshot;
      pending = await nextRequest.received;
      await vi.advanceTimersByTimeAsync(limits.interactionTimeout);
    } finally {
      vi.useRealTimers();
    }

    try {
      expect(await creating).toMatchObject({
        outcome: "unknown",
        result: { sessionId: pending.sessionId },
      });

      expect(sessions.list().sessions).toContainEqual(
        expect.objectContaining({
          id: pending.sessionId,
          state: "starting",
        }),
      );
    } catch (error) {
      pending.discard();
      throw error;
    }

    pending.forward();

    await expect
      .poll((): Session[] => sessions.list().sessions, polling)
      .toContainEqual(expect.objectContaining({ id: pending.sessionId, state: "running" }));
  },
  polling.timeout * 2,
);

test.skipIf(process.platform === "win32")(
  "a recorder exit with the configuration still unclaimed and no server confirms launch failed",
  async (): Promise<void> => {
    const context: Fixture = await fixture();
    const { agent, pipes, workspaceId } = context;
    const pending: Promise<RecorderPacket> = holdCreateRequest(pipes);

    const creation: Promise<Session | Reply> = agent.sessions
      .create({ workspaceId }, context.signal)
      .catch((error: unknown): Reply => errorReply("create", error));

    const request: RecorderPacket = await pending;
    const sessionId: string = string(request.sessionId);
    const recorder: number = recorderPid(agent);

    process.kill(recorder, "SIGSTOP");
    request.forward();
    process.kill(recorder, "SIGKILL");
    const result: Session | Reply = await creation;

    expect(result).toMatchObject({
      outcome: "failed",
      error: { code: "recording_unavailable", message: expect.stringContaining("SIGKILL") },
    });

    expect(result).not.toHaveProperty("result");
    expect(agent.sessions.list().sessions).toEqual([]);

    await expect(
      agent.dispatch("sessions.snapshot", { workspaceId, sessionId }, context.signal),
    ).rejects.toMatchObject({ code: "not_found" });
  },
);

test("a same-name directory replacement cannot run the pending command", async (): Promise<void> => {
  const { agent, pipes, directory, signal }: Fixture = await fixture();
  const workspacePath: string = join(directory, "workspace");

  await mkdir(workspacePath);
  const workspaceId: string = (await agent.metadata.add(workspacePath)).id;
  const requested: Promise<RecorderPacket> = holdCreateRequest(pipes);
  const output: string = join(directory, "ran");

  const command: string = finishingNodeCommand(
    `
    const { writeFileSync } = require("node:fs");
    const [outputPath] = process.argv.slice(1);

    writeFileSync(outputPath, "ran");
  `,
    [output],
  );

  const creating: Promise<Session> = agent.sessions.create({ workspaceId, command }, signal);
  const request: RecorderPacket = await requested;

  await rename(workspacePath, join(directory, "moved"));
  await mkdir(workspacePath);
  request.forward();

  await expect(creating).rejects.toMatchObject({ outcome: "failed", code: "conflict" });
  await expect(access(output)).rejects.toMatchObject({ code: "ENOENT" });
  expect(agent.sessions.list().sessions).toEqual([]);
});

test("a direct pre-launch failure reports the recorder diagnosis once", async (): Promise<void> => {
  const { agent, pipes, workspaceId, signal, directory }: Fixture = await fixture();
  const pending: Promise<RecorderPacket> = holdCreateRequest(pipes);
  const confirmation: Promise<RecorderPacket> = holdReply(pipes, "create");
  const creating: Promise<Session> = agent.sessions.create({ workspaceId }, signal);
  const request: RecorderPacket = await pending;

  request.forward({ ...request.value, workspacePath: join(directory, "absent") });
  const reply: RecorderPacket = await confirmation;
  const failure: Record<string, unknown> = record(reply.value.reply);

  expect(failure.outcome).toBe("failed");
  const diagnosis: Record<string, unknown> = record(failure.error);

  reply.forward();

  await expect(creating).rejects.toMatchObject({
    outcome: "failed",
    code: diagnosis.code,
    message: diagnosis.message,
  });
});

test.skipIf(process.platform === "win32")(
  "a pre-launch failure during failed inspection settles the timeout with the recorder diagnosis",
  async (): Promise<void> => {
    const context: Fixture = await fixture();
    const { agent, pipes, workspaceId } = context;
    const pending: Promise<RecorderPacket> = holdCreateRequest(pipes);
    const confirmation: Promise<RecorderPacket> = holdReply(pipes, "create");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    onTestFinished((): void => {
      vi.useRealTimers();
    });

    const creation: Promise<Session | Reply> = agent.sessions
      .create({ workspaceId }, context.signal)
      .catch((error: unknown): Reply => errorReply("create", error));

    const request: RecorderPacket = await pending;
    const sessionId: string = string(request.sessionId);
    const { pendingConfig } = sessionFiles(join(agent.config.runDir, sessionId));

    await filesystem.rm(pendingConfig);
    request.forward();
    const reply: RecorderPacket = await confirmation;

    expect(reply.value.reply).toMatchObject({ outcome: "failed", error: { code: "not_found" } });
    const reason: string = string(record(record(reply.value.reply).error).message);
    const inspect: typeof tmux = terminalNode.tmux;

    const inspection: MockInstance<typeof tmux> = vi
      .spyOn(terminalNode, "tmux")
      .mockImplementationOnce(async (...args: Parameters<typeof tmux>): Promise<string> => {
        reply.forward();

        return inspect(...args);
      });

    try {
      await vi.advanceTimersByTimeAsync(limits.interactionTimeout);
      const result: Session | Reply = await creation;

      expect(result).toMatchObject({
        outcome: "failed",
        error: { code: "timeout", message: expect.stringContaining(reason) },
      });

      expect(result).toMatchObject({
        error: { message: expect.stringContaining("terminal inspection failed") },
      });

      expect(result).not.toHaveProperty("result");
      expect(agent.sessions.list().sessions).toEqual([]);

      await expect(
        agent.dispatch("sessions.snapshot", { workspaceId, sessionId }, context.signal),
      ).rejects.toMatchObject({ code: "not_found" });
    } finally {
      inspection.mockRestore();
    }
  },
);

test.skipIf(process.platform === "win32").each(["inspection", "end"] as const)(
  "a late rejection before launch releases the registration during %s without an exit result",
  async (cleanup: "inspection" | "end"): Promise<void> => {
    const context: Fixture = await fixture();
    const sessions: Agent["sessions"] = context.agent.sessions;
    const workspacePath: string = join(context.directory, "workspace");

    await mkdir(workspacePath);
    const workspaceId: string = (await context.agent.metadata.add(workspacePath)).id;

    const requested: Promise<RecorderPacket> = holdCreateRequest(context.pipes);
    const confirmation: Promise<RecorderPacket> = holdReply(context.pipes, "create");
    let reply: RecorderPacket;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const creating: Promise<Session> = sessions.create({ workspaceId }, context.signal);

      const launch: RecorderPacket = await requested;

      await filesystem.rename(workspacePath, join(context.directory, "moved"));
      launch.forward();
      reply = await confirmation;
      expect(reply.value.reply).toMatchObject({ outcome: "failed", error: { code: "not_found" } });

      const timeout: Promise<void> = expect(creating).rejects.toMatchObject({
        outcome: "unknown",
        result: { sessionId: reply.sessionId },
      });

      await vi.advanceTimersByTimeAsync(limits.interactionTimeout);
      await timeout;
    } finally {
      vi.useRealTimers();
    }

    expect(sessions.list().sessions).toMatchObject([{ id: reply.sessionId, state: "starting" }]);
    const target: Target = { workspaceId, sessionId: string(reply.sessionId) };

    if (cleanup === "end") {
      const requested: Promise<RecorderPacket> = observeEndRequest(context.pipes, target.sessionId);
      const endReply: Promise<RecorderPacket> = holdReply(context.pipes, "end");
      const ending: Promise<{ ended: true }> = sessions.end(target);

      await requested;

      const snapshot: Promise<void> = expect(
        sessions.snapshot({ ...target }),
      ).rejects.toMatchObject({
        code: "not_found",
      });

      const waiting: Promise<void> = expect(sessions.wait({ ...target })).rejects.toMatchObject({
        code: "not_found",
      });

      reply.forward();
      (await endReply).forward();
      await Promise.all([ending, snapshot, waiting]);
    } else {
      reply.forward();
    }

    await expect.poll((): Session[] => sessions.list().sessions, polling).toEqual([]);

    await expect(
      context.agent.dispatch("sessions.wait", { ...target }, context.signal),
    ).rejects.toMatchObject({ code: "not_found" });
  },
  polling.timeout * 2,
);

const windowsServerStates = ["before launch", "after pane removal", "after server exit"] as const;

test.runIf(process.platform === "win32").each(windowsServerStates)(
  "Windows keeps a creation with no recorder reply until the server stops (%s)",
  async (state: (typeof windowsServerStates)[number]): Promise<void> => {
    const context: Fixture = await fixture();
    const { agent, pipes, workspaceId, directory } = context;
    const sessions: Agent["sessions"] = agent.sessions;

    const held: Promise<RecorderPacket> =
      state === "before launch" ? holdCreateRequest(pipes) : holdReply(pipes, "create");

    const creation: Promise<Session | Reply> = sessions
      .create({ workspaceId, command: endingCommand(17) }, context.signal)
      .catch((error: unknown): Reply => errorReply("create", error));

    const packet: RecorderPacket = await held;
    const sessionId: string = string(packet.sessionId);
    const socket: string = sessionFiles(join(agent.config.runDir, sessionId)).socket;

    if (state !== "before launch") {
      await expect
        .poll((): Promise<string> => readFile(join(directory, "ready"), "utf8"), polling)
        .toBe("ready");
    }

    process.kill(recorderPid(agent), "SIGKILL");
    if (state !== "before launch") {
      // Holding the original reply keeps the agent from inspecting the server until it drains.
      await expect.poll((): boolean => sessions.recorder.available, polling).toBe(false);
      await tmux(socket, [state === "after pane removal" ? "kill-session" : "kill-server"]);
    }

    packet.discard();

    expect(await creation).toMatchObject({
      outcome: "unknown",
      error: { code: "recording_unavailable" },
      result: { sessionId },
    });

    if (state === "after server exit") {
      await expect.poll((): Session[] => sessions.list().sessions, polling).toEqual([]);

      expect(await sessions.snapshot({ workspaceId, sessionId })).toMatchObject({
        reason: "ended",
      });

      return;
    }

    const exitEmpty: string = await tmux(socket, ["show-options", "-s", "-v", "exit-empty"]);

    expect(exitEmpty.trim()).toBe("off");
    await expect(tmux(socket, ["list-panes", "-a"])).rejects.toThrow();
    expect(sessions.list().sessions).toMatchObject([{ id: sessionId, state: "starting" }]);
    await sessions.end({ workspaceId, sessionId });
    expect(sessions.list().sessions).toEqual([]);
  },
  polling.timeout * 2,
);

test.runIf(process.platform === "win32")(
  "Windows recovery preserves a live program when its server socket has moved",
  async (): Promise<void> => {
    const context: Fixture = await fixture();
    const target: Target = await createEnding(context);
    const sessions: Agent["sessions"] = context.agent.sessions;
    const directory: string = join(context.agent.config.runDir, target.sessionId);
    const moved: string = join(directory, "moved.sock");

    await rename(sessionFiles(directory).socket, moved);
    process.kill(recorderPid(context.agent), "SIGKILL");
    await unavailable(context, target);
    expect(sessions.recover(target).webStatus).toBe("unavailable");
    await unavailable(context, target);

    const dead: string = await tmux(moved, ["list-panes", "-a", "-F", "#{pane_dead}"]);

    expect(dead.trim()).toBe("0");
    await sessions.end(target);
    expect(sessions.list().sessions).toEqual([]);
  },
  polling.timeout * 2,
);

test.runIf(process.platform === "win32")(
  "a pre-launch failure received during cancellation releases the empty Windows server",
  async (): Promise<void> => {
    const context: Fixture = await fixture();
    const { agent, pipes, workspaceId } = context;
    const confirmation: Promise<RecorderPacket> = holdReply(pipes, "create");

    // Keep the prestarted server's working directory but prevent the control client from spawning.
    pipes.input = (packet: RecorderPacket): void => {
      if (packet.type === "create") {
        packet.forward({ ...packet.value, workspacePath: join(context.directory, "absent") });
      } else {
        packet.forward();
      }
    };

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    onTestFinished((): void => {
      vi.useRealTimers();
    });

    const creating: Promise<Session | Reply> = agent.sessions
      .create({ workspaceId }, context.signal)
      .catch((error: unknown): Reply => errorReply("create", error));

    const reply: RecorderPacket = await confirmation;
    const sessionId: string = string(reply.sessionId);

    expect(reply.value.reply).toMatchObject({ outcome: "failed" });
    const reason: string = string(record(record(reply.value.reply).error).message);

    pipes.input = (packet: RecorderPacket): void => {
      if (packet.type === "cancelCreate") {
        reply.forward();
      }

      packet.forward();
    };

    await vi.advanceTimersByTimeAsync(limits.interactionTimeout);
    const result: Session | Reply = await creating;

    expect(result).toMatchObject({
      outcome: "failed",
      error: { code: "timeout", message: expect.stringContaining(reason) },
    });

    expect(result).not.toHaveProperty("result");
    expect(agent.sessions.list().sessions).toEqual([]);

    await expect(
      agent.dispatch("sessions.snapshot", { workspaceId, sessionId }, context.signal),
    ).rejects.toMatchObject({ code: "not_found" });

    expect(await filesystem.readdir(join(context.directory, "run"))).toEqual([]);
  },
);

test.skipIf(process.platform === "win32").each(["reply", "late reply", "recorder exit"] as const)(
  "a stopped tmux server releases an uncertain creation after a %s",
  async (settlement: "reply" | "late reply" | "recorder exit"): Promise<void> => {
    const context: Fixture = await fixture();
    const sessions: Agent["sessions"] = context.agent.sessions;
    const confirmation: Promise<RecorderPacket> = holdReply(context.pipes, "create");

    if (settlement === "late reply") {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

      onTestFinished((): void => {
        vi.useRealTimers();
      });
    }

    const creating: Promise<Session | Reply> = sessions
      .create({ workspaceId: context.workspaceId }, context.signal)
      .catch((error: unknown): Reply => errorReply("create", error));

    const reply: RecorderPacket = await confirmation;

    if (!reply.sessionId) {
      throw new Error("Expected the creation identity");
    }

    const socket: string = join(context.directory, "run", reply.sessionId, "tmux.sock");

    await tmux(socket, ["kill-server"]);

    await expect
      .poll(async ({ signal }: { signal: AbortSignal }): Promise<boolean> => {
        try {
          await tmux(socket, ["list-panes"], { deadline: signal });

          return false;
        } catch (error) {
          if (tmuxServerMissing(error, { socketExpected: true })) {
            return true;
          }

          throw error;
        }
      }, polling)
      .toBe(true);

    if (settlement === "late reply") {
      await vi.advanceTimersByTimeAsync(limits.interactionTimeout);
      vi.useRealTimers();
      expect(await creating).toMatchObject({ outcome: "unknown" });
      expect(sessions.list().sessions).toMatchObject([{ id: reply.sessionId, state: "starting" }]);
    }

    if (settlement === "recorder exit") {
      reply.discard();
      process.kill(recorderPid(context.agent), "SIGKILL");
    } else {
      reply.forward({
        type: "reply",
        reply: {
          id: record(reply.value.reply).id,
          outcome: "unknown",
          error: { code: "io_error", message: "Creation could not be confirmed" },
          result: { sessionId: reply.sessionId },
        },
      });
    }

    expect(await creating).toMatchObject({
      outcome: "unknown",
      result: { sessionId: reply.sessionId },
    });

    await expect.poll((): Session[] => sessions.list().sessions, polling).toEqual([]);

    expect(
      await sessions.snapshot({ workspaceId: context.workspaceId, sessionId: reply.sessionId }),
    ).toMatchObject({ reason: "ended", explicit: false });
  },
  polling.timeout * 2,
);

const startupEvidence = [
  { description: "startup rejection", action: "reject" },
  { description: "late success", action: "confirm-after-timeout" },
  { description: "late rejection", action: "reject-after-timeout" },
  { description: "program status without a reply", action: "report-status" },
  {
    description: "recorder exit without a reply or remaining configuration",
    action: "kill-recorder",
    configuration: "remove",
  },
  {
    description: "recorder exit with a recreated pending configuration",
    action: "kill-recorder",
    configuration: "recreate-pending",
  },
] as const;

for (const scenario of startupEvidence) {
  const title: string = `${scenario.description} keeps a live pane registered when the established socket disappears`;

  test.skipIf(process.platform === "win32")(title, async (): Promise<void> => {
    const context: Fixture = await fixture();
    const sessions: Agent["sessions"] = context.agent.sessions;
    const confirmation: Promise<RecorderPacket> = holdReply(context.pipes, "create");

    const command: string | undefined =
      scenario.action === "report-status"
        ? 'printf "\x1b]7501;state=done:msg=TUFUQ0hFRCBSRUNFSVBU\x07"; read input'
        : undefined;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    onTestFinished((): void => {
      vi.useRealTimers();
    });

    const creating: Promise<Session> = sessions.create(
      { workspaceId: context.workspaceId, command },
      context.signal,
    );

    const reply: RecorderPacket = await confirmation;

    if (!reply.sessionId) {
      throw new Error("Expected the creation identity");
    }

    const target: Target = { workspaceId: context.workspaceId, sessionId: reply.sessionId };

    const { socket, config, pendingConfig }: ReturnType<typeof sessionFiles> = sessionFiles(
      join(context.directory, "run", target.sessionId),
    );

    const moved: string = join(context.directory, "moved.sock");

    await filesystem.rename(socket, moved);
    try {
      const rejected: Promise<void> = expect(creating).rejects.toMatchObject({
        code: scenario.action === "reject" ? "unsupported" : "timeout",
        outcome: "unknown",
        result: { sessionId: target.sessionId },
      });

      if (scenario.action === "reject") {
        reply.forward(failedReply(reply, recorderStartupCheckFailed, "tmux configuration failed"));
      } else {
        await vi.advanceTimersByTimeAsync(limits.interactionTimeout);
      }

      vi.useRealTimers();
      await rejected;

      if (scenario.action === "confirm-after-timeout") {
        expect(reply.value.reply).toMatchObject({ outcome: "succeeded" });
        reply.forward();
      } else if (scenario.action === "reject-after-timeout") {
        reply.forward(failedReply(reply, recorderStartupCheckFailed, "tmux configuration failed"));
      } else if (scenario.action === "report-status") {
        reply.discard();

        await expect
          .poll((): Session[] => sessions.list().sessions, polling)
          .toMatchObject([{ programStatus: { records: 1 } }]);
      } else if (scenario.action === "kill-recorder") {
        if (scenario.configuration === "remove") {
          await filesystem.rm(config);
        } else {
          await filesystem.copyFile(config, pendingConfig);
        }

        reply.discard();
        process.kill(recorderPid(context.agent), "SIGKILL");
        await expect.poll((): number | undefined => sessions.recorder.pid, polling).toBeUndefined();
      }

      await sessions.recorder.close();
      await expect(sessions.end(target)).rejects.toMatchObject({ code: "command_failed" });
      expect(sessions.list().sessions).toMatchObject([{ id: target.sessionId, state: "starting" }]);

      await expect(
        context.agent.dispatch("sessions.snapshot", { ...target }, context.signal),
      ).rejects.toMatchObject({
        code: "recording_unavailable",
      });

      expect(await tmux(moved, ["display-message", "-p", "#{pane_dead}"])).toBe("0\n");
    } finally {
      if (sessions.list().sessions.length) {
        await filesystem.rename(moved, socket);
      } else {
        await tmux(moved, ["kill-server"]);
      }
    }

    await sessions.end(target);
    expect(sessions.list().sessions).toEqual([]);
  });
}

// Windows creation cancellation drains recorder output before pane inspection.
test.skipIf(process.platform === "win32")(
  "a creation timeout includes a startup rejection received during cleanup",
  async (): Promise<void> => {
    const context: Fixture = await fixture();
    const exitCode: number = 17;
    const diagnostic: string = "tmux configuration failed";

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { creating, reply, sessionId } = await holdSuccessfulCreation(
        context,
        endingCommand(exitCode),
      );

      const heldEnd: ReturnType<typeof holdEnd> = holdEnd(context.pipes, sessionId);
      const cleanupRequested: Promise<RecorderPacket> = observeEndRequest(context.pipes, sessionId);

      await writeFile(join(context.directory, "go"), "go");
      await heldEnd.received;

      const creationFailure: Promise<void> = expect(creating).rejects.toMatchObject({
        code: "timeout",
        outcome: "unknown",
        result: { sessionId },
        message: `Recorder did not acknowledge the operation; terminal startup rejected: ${diagnostic}`,
      });

      await vi.advanceTimersByTimeAsync(limits.interactionTimeout);
      await cleanupRequested;
      reply.forward(failedReply(reply, recorderStartupCheckFailed, diagnostic));
      heldEnd.release();
      await creationFailure;

      expect(context.agent.sessions.list().sessions).toEqual([]);

      expect(
        await context.agent.sessions.snapshot({ workspaceId: context.workspaceId, sessionId }),
      ).toMatchObject({ reason: "ended", exitCode, explicit: false });
    } finally {
      vi.useRealTimers();
    }
  },
);

const creationCleanup = ["successful cleanup", "tmux failure", "directory failure"] as const;

test.skipIf(process.platform === "win32").each(creationCleanup)(
  "a lost creation reply keeps its diagnosis, ID and delayed final screen after %s",
  async (cleanup: (typeof creationCleanup)[number]): Promise<void> => {
    const context: Fixture = await fixture();
    const confirmation: Promise<RecorderPacket> = holdReply(context.pipes, "create");

    const creating: Promise<Session | Reply> = context.agent.sessions
      .create({ workspaceId: context.workspaceId, command: endingCommand(7) }, context.signal)
      .catch((error: unknown): Reply => errorReply("create", error));

    const reply: RecorderPacket = await confirmation;

    if (!reply.sessionId) {
      throw new Error("Expected the creation identity");
    }

    const target: Target = { workspaceId: context.workspaceId, sessionId: reply.sessionId };
    const held: ReturnType<typeof holdEnd> = holdEnd(context.pipes, target.sessionId);

    const removalRequested: Promise<RecorderPacket> = observeEndRequest(
      context.pipes,
      target.sessionId,
    );

    const directory: string = join(context.directory, "run", target.sessionId);
    const removalError: Error = new Error("Could not remove the terminal directory");

    if (cleanup === "tmux failure") {
      transport.failedSocket = join(directory, "tmux.sock");
    } else if (cleanup === "directory failure") {
      rejectDirectoryRemovals(new Map([[directory, removalError]]));
    }

    await writeFile(join(context.directory, "go"), "go");
    const ended: RecorderPacket = await held.received;

    reply.forward({
      type: "reply",
      reply: {
        id: record(reply.value.reply).id,
        outcome: "unknown",
        error: { code: "timeout", message: "Creation confirmation was lost" },
      },
    });

    await removalRequested;
    const concurrent: Promise<void>[] = [];

    if (cleanup === "directory failure") {
      concurrent.push(
        expect(context.agent.sessions.end(target)).rejects.toBe(removalError),
        expect(context.agent.sessions.close()).rejects.toMatchObject({ errors: [removalError] }),
      );
    }

    held.deliverEnd();

    expect(await context.agent.sessions.snapshot({ ...target, attrs: true })).toEqual(
      ended.value.result,
    );

    held.release();
    const creation: Session | Reply = await creating;

    expect(creation).toMatchObject({
      outcome: "unknown",
      result: { sessionId: target.sessionId },
      error: {
        code: "timeout",
        message: expect.stringContaining("Creation confirmation was lost"),
      },
    });

    if (cleanup === "tmux failure") {
      expect(creation).toMatchObject({
        error: {
          message: expect.stringContaining("Controlled terminal termination transport failure"),
        },
      });

      expect(context.agent.sessions.list().sessions).toMatchObject([
        { id: target.sessionId, state: "ended", webStatus: "unavailable" },
      ]);

      transport.failedSocket = undefined;
      await context.agent.sessions.end(target);
    } else if (cleanup === "directory failure") {
      await Promise.all(concurrent);

      expect(creation).toMatchObject({
        error: { message: expect.stringContaining(removalError.message) },
      });
    }

    expect(context.agent.sessions.list().sessions).toEqual([]);

    expect(await context.agent.sessions.snapshot({ ...target, attrs: true })).toEqual(
      ended.value.result,
    );
  },
);

test.skipIf(process.platform === "win32")(
  "ending waits for a stopping recorder to drain its real final screen",
  async () => {
    const context = await fixture();
    const target = await createEnding(context);
    const held = holdEnd(context.pipes, target.sessionId);

    await writeFile(join(context.directory, "go"), "go");
    const ended = await held.received;
    const pid = recorderPid(context.agent);

    process.kill(pid, "SIGKILL");
    await expect.poll(() => context.agent.sessions.recorder.available, polling).toBe(false);
    let completed = false;

    const ending = context.agent.sessions.end(target).then(() => {
      completed = true;
    });

    await new Promise<void>((resolve) => setImmediate(resolve));
    const observing = context.agent.sessions.snapshot({ ...target, attrs: true });

    held.deliverEnd();
    expect(await observing).toEqual(ended.value.result);
    expect(completed).toBe(false);
    held.release();
    await ending;
    expect(context.agent.sessions.recorder.pid).toBeUndefined();
    expect(context.agent.sessions.list().sessions).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "an unacknowledged end keeps its registration until the real recorder result arrives",
  async () => {
    const context = await fixture();

    const session = await context.agent.sessions.create(
      { workspaceId: context.workspaceId },
      context.signal,
    );

    const target = { workspaceId: context.workspaceId, sessionId: session.id };
    const endRequested = packetEvent();

    context.pipes.input = (packet): void => {
      if (packet.type === "end") {
        endRequested.receive(packet);
      } else {
        packet.forward();
      }
    };

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ending = context.agent.sessions.end(target);
    const timeout = expect(ending).rejects.toMatchObject({ code: "timeout", outcome: "unknown" });
    let held: RecorderPacket;

    try {
      held = await endRequested.received;
      await vi.advanceTimersByTimeAsync(limits.interactionTimeout);
    } finally {
      vi.useRealTimers();
    }

    await timeout;
    expect(context.agent.sessions.list().sessions.map((item) => item.id)).toContain(session.id);

    expect(
      (
        await tmux(join(context.directory, "run", session.id, "tmux.sock"), [
          "list-panes",
          "-F",
          "#{pane_dead}",
        ])
      ).trim(),
    ).toBe("0");

    held.forward();
    await expect.poll(() => context.agent.sessions.list().sessions, polling).toEqual([]);

    expect(await context.agent.sessions.snapshot(target)).toMatchObject({
      reason: "ended",
      explicit: true,
      snapshot: expect.any(Object),
    });
  },
);

test("end timeout termination retains the original FIFO request for its real final screen", async () => {
  const context = await fixture();
  const target = await createEnding(context);
  const held = holdEnd(context.pipes, target.sessionId);

  await writeFile(join(context.directory, "go"), "go");
  const ended = await held.received;
  let endRequests = 0;
  const endRequested = packetEvent();

  context.pipes.input = (packet): void => {
    if (packet.type === "end") {
      endRequests++;
      endRequested.receive(packet);
    }

    packet.forward();
  };

  const terminated = gate();
  let completed = false;

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

  const ending = context.agent.sessions.recorder
    .endSession(target.sessionId, {
      terminateProgram: async (): Promise<void> => {
        await tmux(join(context.directory, "run", target.sessionId, "tmux.sock"), ["kill-server"]);
        terminated.release();
      },
    })
    .then(() => {
      completed = true;
    });

  try {
    await endRequested.received;
    await vi.advanceTimersByTimeAsync(limits.interactionTimeout);
  } finally {
    vi.useRealTimers();
  }

  await terminated.waiting;
  expect(completed).toBe(false);
  expect(endRequests).toBe(1);
  held.deliverEnd();

  expect(await context.agent.sessions.snapshot({ ...target, attrs: true })).toEqual(
    ended.value.result,
  );

  held.release();
  await ending;
  expect(endRequests).toBe(1);

  expect(await context.agent.sessions.snapshot({ ...target, attrs: true })).toEqual(
    ended.value.result,
  );
});

test("a failed end confirmation cannot replace a real result already received", async () => {
  const context = await fixture();

  const session = await context.agent.sessions.create(
    { workspaceId: context.workspaceId },
    context.signal,
  );

  const target = { workspaceId: context.workspaceId, sessionId: session.id };
  const endReply = holdReply(context.pipes, "end");
  const ending = context.agent.sessions.end(target);
  const reply = await endReply;
  const result = await context.agent.sessions.snapshot(target);

  expect(result).toMatchObject({ reason: "ended", explicit: true });

  reply.forward({
    type: "reply",
    reply: {
      id: record(reply.value.reply).id,
      outcome: "unknown",
      error: { code: "timeout", message: "End confirmation was lost" },
    },
  });

  await ending;
  expect(await context.agent.sessions.wait(target)).toEqual(result);
});

test("recovery in flight is retired by normal agent shutdown without replacing its end result", async () => {
  const context = await fixture();

  const session = await context.agent.sessions.create(
    { workspaceId: context.workspaceId },
    context.signal,
  );

  const target = { workspaceId: context.workspaceId, sessionId: session.id };

  process.kill(recorderPid(context.agent), "SIGKILL");
  await unavailable(context, target);
  const recoveredReply = holdReply(context.pipes, "recover");

  context.agent.sessions.recover(target);
  const reply = await recoveredReply;
  const closing = context.agent.close();

  reply.forward();
  await closing;
  expect(context.agent.sessions.list().sessions).toEqual([]);

  expect(await context.agent.sessions.snapshot(target)).toMatchObject({
    reason: "ended",
    explicit: true,
  });
});

test("an end rejected by the IPC backlog leaves a concurrent recovery usable", async (): Promise<void> => {
  const context: Fixture = await fixture();
  const sessions: Agent["sessions"] = context.agent.sessions;
  const target: Target = await createEnding(context);

  process.kill(recorderPid(context.agent), "SIGKILL");
  await unavailable(context, target);
  const confirmation: Promise<RecorderPacket> = holdReply(context.pipes, "recover");

  expect(sessions.recover(target)).toMatchObject({ webStatus: "unavailable" });
  const reply: RecorderPacket = await confirmation;

  expect(reply.value.reply).toMatchObject({ outcome: "succeeded" });
  const resume: () => Promise<void> = await fillRecorderBacklog(context, target);

  try {
    const ending: Promise<{ ended: true }> = sessions.end(target);

    reply.forward();
    await expect(ending).rejects.toMatchObject({ code: "limit_exceeded" });
  } finally {
    await resume();
  }

  expect(sessions.list().sessions).toMatchObject([
    { id: target.sessionId, webStatus: "available" },
  ]);

  expect(await sessions.snapshot({ ...target })).toMatchObject({ reason: "full" });
});

test.each(["with a prior fault", "without a prior fault"] as const)(
  "a live pane confirmed after a creation timeout is published once %s",
  async (scenario: "with a prior fault" | "without a prior fault"): Promise<void> => {
    const { agent, workspaceId, pipes, signal } = await fixture();
    const published: Session[] = [];
    const fault: ReturnType<typeof gate> = gate();
    let diagnostic: string | undefined;

    const sessions: Sessions = new Sessions(agent.config, agent.metadata, {
      changed(session: Session | Target): void {
        if ("state" in session && session.state === "running") {
          published.push({ ...session });
        }
      },
      frame(message: RecorderMessage): void {
        if (message.type === "fault") {
          diagnostic ??= message.error.message;
          fault.release();
        }
      },
      notice(): void {},
      recorderExited(): void {},
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const confirmation: Promise<RecorderPacket> = holdReply(pipes, "create");
      const creating: Promise<Session> = sessions.create({ workspaceId }, signal);
      const reply: RecorderPacket = await confirmation;
      const sessionId: string = string(reply.sessionId);

      expect(reply.value.reply).toMatchObject({ outcome: "succeeded" });
      if (scenario === "with a prior fault") {
        const socket: string = sessionFiles(join(agent.config.runDir, sessionId)).socket;

        process.kill(await controlProcessPid(socket), "SIGKILL");
        await fault.waiting;
      } else {
        expect(diagnostic).toBeUndefined();
      }

      await vi.advanceTimersByTimeAsync(limits.interactionTimeout);
      const created: Session = await creating;

      expect(created).toMatchObject({
        id: sessionId,
        state: "running",
        webStatus: "unavailable",
        webReason: diagnostic ?? "Recorder did not acknowledge the operation",
      });

      expect(published).toEqual([created]);
      reply.forward();
      expect(published).toHaveLength(1);
      expect(sessions.list(workspaceId).sessions).toEqual([created]);
    } finally {
      vi.useRealTimers();
      pipes.release();
      await sessions.close();
    }
  },
  polling.timeout * 2,
);

test(
  "a recording fault before a successful create reply stays visible until the program exits",
  async (): Promise<void> => {
    const context: Fixture = await fixture();
    const sessions: Agent["sessions"] = context.agent.sessions;
    const exitCode: number = 17;

    const { creating, reply, sessionId, directory } = await holdSuccessfulCreation(
      context,
      endingCommand(exitCode),
    );

    const failure: ReturnType<typeof packetEvent> = packetEvent();

    context.pipes.output = (packet: RecorderPacket): void => {
      packet.forward();
      if (packet.type === "fault") {
        failure.receive(packet);
      }
    };

    process.kill(await controlProcessPid(sessionFiles(directory).socket), "SIGKILL");
    const fault: RecorderPacket = await failure.received;

    reply.forward();

    const recording: Pick<Session, "id" | "state" | "webStatus" | "webReason"> = {
      id: sessionId,
      state: "running",
      webStatus: "unavailable",
      webReason: string(record(fault.value.error).message),
    };

    await expect(creating).resolves.toMatchObject(recording);
    expect(sessions.list().sessions).toMatchObject([recording]);
    await writeFile(join(context.directory, "go"), "go");
    await expect.poll((): Session[] => sessions.list().sessions, polling).toEqual([]);

    expect(await sessions.snapshot({ workspaceId: context.workspaceId, sessionId })).toMatchObject({
      reason: "ended",
      exitCode,
      explicit: false,
    });
  },
  polling.timeout * 2,
);

test.each(["create", "recover"] as const)(
  "a fault in the same batch as a successful %s reply stays visible after a rejected end",
  async (action: "create" | "recover"): Promise<void> => {
    const context: Fixture = await fixture();
    const sessions: Agent["sessions"] = context.agent.sessions;
    let creating: Promise<Session> | undefined;
    let reply: RecorderPacket;

    if (action === "create") {
      const confirmation: Promise<RecorderPacket> = holdReply(context.pipes, action);

      creating = sessions.create({ workspaceId: context.workspaceId }, context.signal);
      reply = await confirmation;
    } else {
      const target: Target = await createEnding(context);

      process.kill(recorderPid(context.agent), "SIGKILL");
      await unavailable(context, target);
      const confirmation: Promise<RecorderPacket> = holdReply(context.pipes, action);

      sessions.recover(target);
      reply = await confirmation;
    }

    expect(reply.value.reply).toMatchObject({ outcome: "succeeded" });
    if (!reply.sessionId) {
      throw new Error("Expected the recording identity");
    }

    const target: Target = { workspaceId: context.workspaceId, sessionId: reply.sessionId };
    const socket: string = join(context.directory, "run", target.sessionId, "tmux.sock");
    const failure: ReturnType<typeof packetEvent> = packetEvent();

    context.pipes.output = (packet: RecorderPacket): void => {
      if (packet.type === "fault") {
        failure.receive(packet);
      } else {
        packet.forward();
      }
    };

    process.kill(await controlProcessPid(socket), "SIGKILL");
    const fault: RecorderPacket = await failure.received;
    const resume: () => Promise<void> = await fillRecorderBacklog(context, target);

    try {
      const ending: Promise<{ ended: true }> = sessions.end(target);

      reply.forward();
      fault.forward();
      await expect(ending).rejects.toMatchObject({ code: "limit_exceeded" });
    } finally {
      await resume();
    }

    const unavailableRecording: Pick<Session, "id" | "webStatus" | "webReason"> = {
      id: target.sessionId,
      webStatus: "unavailable",
      webReason: string(record(fault.value.error).message),
    };

    if (creating) {
      await expect(creating).resolves.toMatchObject(unavailableRecording);
    }

    expect(sessions.list().sessions).toMatchObject([unavailableRecording]);
    expect(sessions.recover(target).webStatus).toBe("unavailable");

    await expect
      .poll((): Session[] => sessions.list().sessions, polling)
      .toMatchObject([{ webStatus: "available" }]);

    expect(await sessions.snapshot({ ...target })).toMatchObject({ reason: "full" });
  },
);

test("a creation rejected by the recorder backlog releases its unsubmitted registration", async (): Promise<void> => {
  const context: Fixture = await fixture();
  const target: Target = await createEnding(context);
  const resume: () => Promise<void> = await fillRecorderBacklog(context, target);
  const sessions: Agent["sessions"] = context.agent.sessions;

  try {
    await expect(
      sessions.create({ workspaceId: context.workspaceId }, context.signal),
    ).rejects.toMatchObject({ code: "limit_exceeded" });

    expect(sessions.list().sessions).toMatchObject([{ id: target.sessionId }]);
    expect(await filesystem.readdir(join(context.directory, "run"))).toEqual([target.sessionId]);
  } finally {
    await resume();
  }

  expect(await sessions.snapshot({ ...target })).toMatchObject({ reason: "full" });
});

test("an end rejected by the real IPC backlog preserves the live program and its natural screen", async () => {
  const context = await fixture();
  const target = await createEnding(context);
  const resume = await fillRecorderBacklog(context, target);

  try {
    await expect(context.agent.sessions.end(target)).rejects.toMatchObject({
      code: "limit_exceeded",
    });

    expect(
      (
        await tmux(join(context.directory, "run", target.sessionId, "tmux.sock"), [
          "list-panes",
          "-F",
          "#{pane_dead}",
        ])
      ).trim(),
    ).toBe("0");
  } finally {
    await resume();
  }

  await writeFile(join(context.directory, "go"), "go");
  await expect.poll(() => context.agent.sessions.list().sessions, polling).toEqual([]);
  const result = await context.agent.sessions.snapshot({ ...target, attrs: true });

  expect(result).toMatchObject({ reason: "ended", exitCode: 7, explicit: false });
  expect(JSON.stringify(result)).toContain("LAST-中文");
});

test.each(["succeeded", "failed"] as const)(
  "ending without a recorder preserves the natural exit when termination %s",
  async (outcome: "succeeded" | "failed"): Promise<void> => {
    const context: Fixture = await fixture();

    const session: Session = await context.agent.sessions.create(
      { workspaceId: context.workspaceId },
      context.signal,
    );

    const target: Target = { workspaceId: context.workspaceId, sessionId: session.id };
    const socket: string = join(context.directory, "run", session.id, "tmux.sock");

    const serverPid: number | undefined =
      process.platform === "win32"
        ? undefined
        : Number((await tmux(socket, ["display-message", "-p", "#{pid}"])).trim());

    process.kill(recorderPid(context.agent), "SIGKILL");
    await unavailable(context, target);

    transport.exitBeforeTermination = {
      socket,
      command: finishingNodeCommand(
        'process.stdout.write("NATURAL BEFORE KILL", () => process.exit(7));',
      ),
      fail: outcome === "failed",
    };

    if (outcome === "failed" && serverPid !== undefined) {
      const serverAlive: () => Promise<boolean> = await observeProcess(serverPid);

      await expect(context.agent.sessions.end(target)).rejects.toMatchObject({
        outcome: "partial",
        code: "command_failed",
        message: expect.stringContaining("Controlled termination failure after natural exit"),
        result: { ended: true },
      });

      const result: SnapshotResult = await context.agent.sessions.snapshot({ ...target });

      expect(result).toMatchObject({ reason: "ended", exitCode: 7, explicit: false });
      expect(await context.agent.sessions.wait({ ...target })).toEqual(result);

      expect(context.agent.sessions.list().sessions).toMatchObject([
        { id: session.id, state: "ended", webStatus: "unavailable" },
      ]);

      const pane: string = await tmux(socket, ["list-panes", "-F", "#{pid} #{pane_dead}"]);

      expect(pane.trim()).toBe(`${serverPid} 1`);
      transport.exitBeforeTermination = undefined;
      await context.agent.sessions.end(target);
      await expect.poll(serverAlive, polling).toBe(false);
    } else {
      await context.agent.sessions.end(target);
    }

    expect(context.agent.sessions.list().sessions).toEqual([]);

    expect(await context.agent.sessions.snapshot({ ...target })).toMatchObject({
      reason: "ended",
      exitCode: 7,
      explicit: false,
    });
  },
);

async function expectPendingCleanup(sessions: Sessions, target: Target): Promise<void> {
  // Recording is unavailable as soon as the program exits. Wait for the cleanup diagnostic.
  await expect
    .poll((): Session[] => sessions.list().sessions, polling)
    .toMatchObject([
      {
        id: target.sessionId,
        state: "ended",
        webStatus: "unavailable",
        webReason: expect.any(String),
      },
    ]);
}

test.skipIf(process.platform === "win32").each(["natural exit", "end without a recorder"] as const)(
  "a suspended TTY client keeps tmux cleanup pending after %s",
  async (ending: "natural exit" | "end without a recorder"): Promise<void> => {
    const context: Fixture = await fixture();

    const target: Target = await createEnding(
      context,
      "\x1b]7501;state=blocked:id=child\x07\x1b]7501;state=done\x07\x1b]9;Read the log\x07",
    );

    const socket: string = join(context.directory, "run", target.sessionId, "tmux.sock");
    const serverPid: number = Number(await tmux(socket, ["display-message", "-p", "#{pid}"]));
    const serverAlive: () => Promise<boolean> = await observeProcess(serverPid);
    const sessions: Agent["sessions"] = context.agent.sessions;

    const bridge: TtyBridge = await TtyBridge.start(
      socket,
      {
        cols: agentLimits.terminalInitialCols,
        rows: agentLimits.terminalInitialRows,
        term: "xterm-256color",
      },
      () => {},
      () => {},
      () => {},
    );

    onTestFinished((): Promise<void> => bridge.stop());

    const clientPid: number = await vi.waitUntil(async (): Promise<number | undefined> => {
      const client: string = await tmux(socket, [
        "list-clients",
        "-F",
        "#{?client_control_mode,,#{client_pid}}",
      ]);

      return client.trim() ? Number(client.trim()) : undefined;
    }, polling);

    let result: SnapshotResult;

    process.kill(clientPid, "SIGSTOP");
    try {
      if (ending === "natural exit") {
        await writeFile(join(context.directory, "go"), "go");
      } else {
        process.kill(recorderPid(context.agent), "SIGKILL");
        await unavailable(context, target);

        await expect(sessions.end(target)).rejects.toMatchObject({
          outcome: "partial",
          result: { ended: true },
        });
      }

      await expectPendingCleanup(sessions, target);
      const pending = sessions.list().sessions.at(0);

      expect(pending?.status).toBeUndefined();
      expect(pending?.programStatus).toBeUndefined();
      expect(await serverAlive()).toBe(true);
      expect((await filesystem.stat(socket)).isSocket()).toBe(true);

      result = await sessions.snapshot({ ...target, attrs: true });
      if (ending === "natural exit") {
        expect(result).toMatchObject({ reason: "ended", explicit: false, exitCode: 7 });
        expect(JSON.stringify(result)).toContain("LAST-中文");
      } else {
        expect(result).toMatchObject({ reason: "ended", explicit: true, exitCode: null });
      }
    } finally {
      process.kill(clientPid, "SIGCONT");
    }

    await expect.poll(serverAlive, polling).toBe(false);
    await expect.poll(() => sessions.list().sessions, polling).toEqual([]);
    if (ending === "natural exit") {
      expect(sessions.list().ended.at(0)).toMatchObject({
        status: { state: "blocked", programId: "child" },
        lastNotice: { state: "notice", body: "Read the log" },
      });
    }

    expect(await sessions.wait({ ...target, attrs: true })).toEqual(result);
  },
  polling.timeout * 2,
);

test.skipIf(process.platform === "win32")(
  "failed tmux cleanup keeps the recorded final screen through automatic server cleanup",
  async (): Promise<void> => {
    const context: Fixture = await fixture();
    const target: Target = await createEnding(context);
    const socket: string = join(context.directory, "run", target.sessionId, "tmux.sock");
    const serverPid: number = Number(await tmux(socket, ["display-message", "-p", "#{pid}"]));
    const serverAlive: () => Promise<boolean> = await observeProcess(serverPid);

    transport.failedSocket = socket;
    await writeFile(join(context.directory, "go"), "go");
    await expectPendingCleanup(context.agent.sessions, target);
    expect(await serverAlive()).toBe(true);

    const pending: ReturnType<typeof expect.objectContaining> = expect.objectContaining({
      code: "busy",
    });

    expect(() => context.agent.sessions.recover(target)).toThrow(pending);
    expect(() => context.agent.sessions.channelOpenStatus(target)).toThrow(pending);
    expect(() => context.agent.sessions.channelStartTarget(target.sessionId)).toThrow(pending);
    expect(() => context.agent.sessions.rename(target, "Renamed")).toThrow(pending);

    const result: SnapshotResult = await context.agent.sessions.snapshot({
      ...target,
      attrs: true,
    });

    expect(result).toMatchObject({ reason: "ended", exitCode: 7, explicit: false });
    expect(JSON.stringify(result)).toContain("LAST-中文");
    transport.failedSocket = undefined;
    await expect.poll(() => context.agent.sessions.list().sessions, polling).toEqual([]);
    await expect.poll(serverAlive, polling).toBe(false);
    expect(await context.agent.sessions.wait({ ...target, attrs: true })).toEqual(result);
  },
  polling.timeout * 2,
);

test.skipIf(process.platform !== "win32")(
  "the Windows recorder and tmux server are isolated from agent console interrupts",
  async (): Promise<void> => {
    const context: Fixture = await fixture();
    const target: Target = await createEnding(context);
    const recorderProcessId: number = recorderPid(context.agent);
    const socket: string = join(context.directory, "run", target.sessionId, "tmux.sock");
    const msysPid: string = await tmux(socket, ["display-message", "-p", "#{pid}"]);
    const serverProcessId: number = await readWindowsPid(msysPid.trim());

    for (const pid of [recorderProcessId, serverProcessId]) {
      const members: number[] = await readConsoleProcessIds(pid);

      expect(members).toContain(pid);
      expect.soft(members).not.toContain(process.pid);
    }

    await context.agent.sessions.end(target);
    expect(recorderPid(context.agent)).toBe(recorderProcessId);
  },
  polling.timeout * 2,
);

test.skipIf(process.platform !== "win32")(
  "Windows timeout preserves a recovered final screen through agent shutdown",
  async () => {
    const context = await fixture();
    const target = await createEnding(context);

    process.kill(recorderPid(context.agent), "SIGKILL");
    await unavailable(context, target);
    context.agent.sessions.recover(target);

    await expect
      .poll(() => context.agent.sessions.list().sessions[0]?.webStatus, polling)
      .toBe("available");

    const held = holdEnd(context.pipes, target.sessionId);

    await writeFile(join(context.directory, "go"), "go");
    const ended = await held.received;
    const endRequested = observeEndRequest(context.pipes, target.sessionId);
    let completed = false;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const ending = context.agent.sessions.end(target).then(() => {
      completed = true;
    });

    try {
      await endRequested;
      await vi.advanceTimersByTimeAsync(limits.interactionTimeout);
    } finally {
      vi.useRealTimers();
    }

    const socket = join(context.directory, "run", target.sessionId, "tmux.sock");

    await expect
      .poll(async () => {
        try {
          await tmux(socket, ["list-panes"]);

          return false;
        } catch (error) {
          if (tmuxServerMissing(error)) {
            return true;
          }

          throw error;
        }
      }, polling)
      .toBe(true);

    expect(completed).toBe(false);
    const snapshot = context.agent.sessions.snapshot({ ...target, attrs: true });
    const waiting = context.agent.sessions.wait({ ...target, attrs: true });
    const closing = context.agent.close();

    held.deliverEnd();
    expect(await snapshot).toEqual(ended.value.result);
    expect(await waiting).toEqual(ended.value.result);
    expect(completed).toBe(false);
    held.release();
    await ending;
    await closing;

    expect(await context.agent.sessions.snapshot({ ...target, attrs: true })).toEqual(
      ended.value.result,
    );
  },
  // Windows process and pipe I/O still uses real time after advancing the recorder deadline.
  60000,
);

test.skipIf(process.platform !== "win32")(
  "Windows timeout terminates a real live program and shutdown settles the pending end",
  async () => {
    const context = await fixture();

    const command = finishingNodeCommand(`
    require("node:fs").writeFileSync("program-pid", String(process.pid));
    process.stdout.write("RUNNING-中文");
    setInterval(() => {}, 60000);
  `);

    const session = await context.agent.sessions.create(
      { workspaceId: context.workspaceId, command },
      context.signal,
    );

    const target = { workspaceId: context.workspaceId, sessionId: session.id };

    await expect
      .poll(() => readFile(join(context.directory, "program-pid"), "utf8"), polling)
      .toMatch(/^\d+$/);

    const pid = Number(await readFile(join(context.directory, "program-pid"), "utf8"));
    const endHeld = packetEvent();

    context.pipes.input = (packet): void => {
      if (packet.type === "end") {
        endHeld.receive(packet);
      } else {
        packet.forward();
      }
    };

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ending = context.agent.sessions.end(target);

    try {
      await endHeld.received;
      await vi.advanceTimersByTimeAsync(limits.interactionTimeout);
    } finally {
      vi.useRealTimers();
    }

    await expect
      .poll(() => {
        try {
          process.kill(pid, 0);

          return false;
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "ESRCH") {
            return true;
          }

          throw error;
        }
      }, polling)
      .toBe(true);

    await expect(context.agent.sessions.wait({ ...target, timeoutMs: 50 })).rejects.toMatchObject({
      code: "recording_unavailable",
    });

    await context.agent.close();
    await ending;
    expect(context.agent.sessions.list().sessions).toEqual([]);

    expect(await context.agent.sessions.wait(target)).toMatchObject({
      reason: "ended",
      explicit: true,
    });
  },
);

test("a failed end restores healthy receipt delivery beyond the original wait deadline", async () => {
  const context = await fixture();
  const target = await createEnding(context);
  const observationTimeoutMs = 1000;
  const firstReply = holdReply(context.pipes, "wait");
  let settled = false;

  const reading = context.agent.sessions
    .wait({
      ...target,
      mode: "attention",
      after: { epoch: "previous", seq: 0 },
      timeoutMs: observationTimeoutMs,
    })
    .then(
      (reply) => {
        settled = true;

        return { reply };
      },
      (error: unknown) => {
        settled = true;

        return { error };
      },
    );

  const held = await firstReply;

  context.pipes.output = undefined;
  const resume = await fillRecorderBacklog(context, target);

  try {
    await expect(context.agent.sessions.end(target)).rejects.toMatchObject({
      code: "limit_exceeded",
    });
  } finally {
    await resume();
  }

  // This later recorder timeout proves the first request's deadline passed while its reply was held.
  expect(
    await context.agent.sessions.wait({
      ...target,
      mode: "exit",
      timeoutMs: observationTimeoutMs,
    }),
  ).toMatchObject({ reason: "timeout" });

  expect(settled).toBe(false);
  held.forward();
  expect(await reading).toMatchObject({ reply: { reason: "reset" } });
});
