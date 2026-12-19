import { afterEach, assert, expect, test, vi, type Mock } from "vitest";
import { access, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import {
  AppError,
  OperationError,
  errorReply,
  limits,
  type AgentEvent,
  type Reply,
  type Session,
  type Workspace,
} from "@kiteline/shared/protocol";
import { sessionFiles, tmux, shellWords } from "@kiteline/shared/terminal/node";
import * as terminalNode from "@kiteline/shared/terminal/node";
import {
  terminalOutputCost,
  recorderShutdown,
  recorderStartupCheckFailed,
  type RecorderCall,
  type RecorderMessage,
} from "@kiteline/shared/protocol/ipc";
import { Agent } from "../src/agent.js";
import { testConfig } from "./support/config.js";
import { delayRecorderOutput, type DelayedRecorderEnd } from "./support/recorder-output.js";
import { controlProcessPid, observeControlProcess } from "./support/control-process.js";
import {
  terminalDirectory,
  removeTerminalDirectory,
  terminalShell,
  nodeCommand,
  terminalCommand,
} from "../../terminal-recorder/test/support/terminal.js";

type SessionObservers = Partial<
  ConstructorParameters<typeof import("../src/terminal/sessions.js").Sessions>[2]
>;

const construction = vi.hoisted(() => ({
  observers: undefined as SessionObservers | undefined,
  delayedEnd: undefined as DelayedRecorderEnd | undefined,
}));

vi.mock("../src/terminal/sessions.js", async (original) => {
  const actual = await original<typeof import("../src/terminal/sessions.js")>();

  return {
    ...actual,
    Sessions: class extends actual.Sessions {
      constructor(...[config, metadata, events]: ConstructorParameters<typeof actual.Sessions>) {
        const observers = construction.observers;

        super(config, metadata, {
          ...events,
          changed: (workspaceId) => {
            events.changed(workspaceId);
            observers?.changed?.(workspaceId);
          },
          frame: (message) => {
            events.frame(message);
            observers?.frame?.(message);
          },
          notice: (message) => {
            events.notice(message);
            observers?.notice?.(message);
          },
        });
      }
    },
  };
});

vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();

  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const child = actual.spawn(...args);

      if (Array.isArray(args[1]) && args[1][0]?.endsWith("/terminal-recorder/dist/main.js")) {
        if (!child.stdout) {
          throw new Error("Expected the recorder stdout pipe");
        }

        Object.defineProperty(child, "stdout", {
          value: delayRecorderOutput(child.stdout, () => construction.delayedEnd),
        });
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
      const job = await actual.spawnJob(...args);

      if (args[1][0]?.replaceAll("\\", "/").endsWith("/terminal-recorder/dist/main.js")) {
        if (!job.stdout) {
          throw new Error("Expected the recorder stdout pipe");
        }

        Object.defineProperty(job, "stdout", {
          value: delayRecorderOutput(job.stdout, () => construction.delayedEnd),
        });
      }

      return job;
    },
  };
});

const candidateIds = vi.hoisted(() => [] as string[]);

vi.mock("node:crypto", async (original) => {
  const crypto = await original<typeof import("node:crypto")>();

  return {
    ...crypto,
    randomBytes: (size: number) =>
      candidateIds.length ? Buffer.from(candidateIds.shift()!, "hex") : crypto.randomBytes(size),
  };
});

const originalInteractionTimeout = limits.interactionTimeout;

const interactionTimeoutOverrides = {
  stalled: { interactionTimeout: 200 },
  recovery: { interactionTimeout: 3000 },
};

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  candidateIds.length = 0;
  const failures: unknown[] = [];

  try {
    for (const cleanup of cleanups.splice(0).reverse()) {
      try {
        await cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
  } finally {
    Object.assign(limits, { interactionTimeout: originalInteractionTimeout });
    construction.delayedEnd = undefined;
  }

  if (failures.length) {
    throw new AggregateError(failures, "Terminal test cleanup failed");
  }
}, 60000);

const pollOptions = { timeout: 5000, interval: 20 };

function outputCredit(message: Extract<RecorderMessage, { type: "bytes" | "frame" }>) {
  if (message.type === "bytes") {
    return terminalOutputCost(Buffer.byteLength(message.dataBase64, "base64"));
  }

  return message.frame.type === "error" || message.frame.type === "input.error"
    ? 0
    : terminalOutputCost(Buffer.byteLength(JSON.stringify(message.frame)));
}

async function fixture({
  rpcTimeout = 30_000,
  observers,
  delayedEnd,
  server = "https://localhost",
}: {
  rpcTimeout?: number;
  observers?: SessionObservers;
  delayedEnd?: DelayedRecorderEnd;
  server?: string;
} = {}): Promise<{ agent: Agent; workspace: Workspace; dataDir: string; signal: AbortSignal }> {
  const dataDir = await terminalDirectory();

  cleanups.push(() => removeTerminalDirectory(dataDir));
  const runDir = join(dataDir, "run");

  await mkdir(runDir);
  construction.observers = observers;
  construction.delayedEnd = delayedEnd;
  let agent: Agent;

  try {
    agent = new Agent(
      testConfig(dataDir, {
        runDir,
        shell: terminalShell,
        limits: { terminalSessionsPerDevice: 3, rpcTimeout },
      }),
      { deviceId: "terminal-test", deviceToken: "local", server },
    );
  } finally {
    construction.observers = undefined;
    // The recorder launches lazily and reads delayedEnd during this fixture's lifetime.
  }

  cleanups.push(() => agent.close());
  const workspace = await agent.metadata.add(dataDir);

  return { agent, workspace, dataDir, signal: new AbortController().signal };
}

async function paneIdentity(dataDir: string, id: string) {
  const socket = join(dataDir, "run", id, "tmux.sock");
  const paneId = (await tmux(socket, ["list-panes", "-F", "#{pane_id}"])).trim();

  return { socket, paneId };
}

test("terminal RPCs keep target guards before values and preserve wire defaults", async () => {
  const { agent, workspace, signal } = await fixture();
  const session = await agent.sessions.create({ workspaceId: workspace.id }, signal);
  const target = { sessionId: session.id, workspaceId: workspace.id };
  const recorder = agent.sessions.recorder;
  const request = vi.spyOn(recorder, "request");
  const methods = ["sessions.snapshot", "sessions.send", "sessions.wait", "sessions.resize"];
  const invalid = { tail: -1, input: { type: "raw" }, timeoutMs: 0, cols: 0, rows: 0 };

  try {
    for (const rejectedTarget of [
      { ...target, sessionId: "missing-session" },
      { ...target, workspaceId: "another-workspace" },
    ]) {
      for (const method of methods) {
        await expect(
          agent.dispatch(method, { ...rejectedTarget, ...invalid }, signal),
        ).rejects.toMatchObject({ code: "not_found" });
      }
    }

    expect(request).not.toHaveBeenCalled();

    await expect(
      agent.dispatch(
        "sessions.send",
        { ...target, input: { type: "text", text: "" }, timeoutMs: null },
        signal,
      ),
    ).resolves.toMatchObject({
      before: { epoch: expect.any(String), seq: expect.any(Number) },
      input: { epoch: expect.any(String), inputSeq: expect.any(Number) },
    });

    await expect(
      agent.dispatch("sessions.resize", { ...target, cols: 80, rows: 24, timeoutMs: null }, signal),
    ).resolves.toEqual({ cols: 80, rows: 24 });

    await expect(
      agent.dispatch(
        "sessions.wait",
        { ...target, quietMs: null, timeoutMs: null, after: "ignored" },
        signal,
      ),
    ).resolves.toMatchObject({ reason: "quiet" });

    process.kill(recorder.pid!, "SIGKILL");

    await expect
      .poll(
        () => agent.sessions.list().sessions.find((item) => item.id === session.id)!.webStatus,
        pollOptions,
      )
      .toBe("unavailable");

    request.mockClear();
    for (const method of methods) {
      await expect(agent.dispatch(method, { ...target, ...invalid }, signal)).rejects.toMatchObject(
        { code: "recording_unavailable" },
      );
    }

    expect(request).not.toHaveBeenCalled();
  } finally {
    request.mockRestore();
  }
}, 15000);

test("short session IDs match exactly and preserve occupied directories and active sessions", async () => {
  const { agent, workspace, dataDir, signal } = await fixture();
  const first = await agent.sessions.create({ workspaceId: workspace.id }, signal);

  expect(first.id).toMatch(/^[a-f0-9]{16}$/);
  const directory = join(dataDir, "run", first.id);

  if (process.platform !== "win32") {
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(sessionFiles(directory).config)).mode & 0o777).toBe(0o600);
  }

  await expect(
    agent.dispatch(
      "sessions.snapshot",
      { sessionId: first.id.slice(0, 8), workspaceId: workspace.id },
      signal,
    ),
  ).rejects.toMatchObject({ code: "not_found" });

  const residue = join(dataDir, "run", "1111111111111111");

  await mkdir(residue);
  await writeFile(join(residue, "retained.txt"), "retain this directory");
  candidateIds.push(first.id, "1111111111111111", "2222222222222222");
  const second = await agent.sessions.create({ workspaceId: workspace.id }, signal);

  expect(second.id).toBe("2222222222222222");
  expect(agent.sessions.list().sessions.find((item) => item.id === first.id)!).toMatchObject(first);
  candidateIds.push(...Array<string>(8).fill(first.id));

  await expect(agent.sessions.create({ workspaceId: workspace.id }, signal)).rejects.toMatchObject({
    code: "busy",
  });

  expect(agent.sessions.list().sessions.map((session) => session.id)).toEqual([
    first.id,
    second.id,
  ]);

  await agent.close();
  expect(await readFile(join(residue, "retained.txt"), "utf8")).toBe("retain this directory");
}, 15000);

test("recording actions start their deadline after values and retain it through recorder delivery", async () => {
  const { agent, workspace, dataDir, signal } = await fixture();
  const session = await agent.sessions.create({ workspaceId: workspace.id }, signal);
  const target = { workspaceId: workspace.id, sessionId: session.id };
  const { socket } = await paneIdentity(dataDir, session.id);
  const size = () => tmux(socket, ["display-message", "-p", "#{pane_width} #{pane_height}"]);
  const beforeSize = await size();
  const recorder = agent.sessions.recorder;
  const original = recorder.request.bind(recorder);
  const snapshotRequest = vi.spyOn(recorder, "request");
  const snapshot = await agent.sessions.snapshot(target);

  expect(snapshotRequest.mock.calls[0]![0]).toMatchObject({ type: "snapshot" });
  expect(snapshotRequest.mock.calls[0]![0]).not.toHaveProperty("deadline");
  snapshotRequest.mockRestore();

  for (const method of ["sessions.send", "sessions.resize", "sessions.wait"] as const) {
    const beforeValues = Date.now();
    const afterValues = beforeValues + 50;
    const clock = vi.spyOn(Date, "now").mockReturnValue(beforeValues);
    const params: Record<string, unknown> = { ...target, timeoutMs: 1 };

    if (method === "sessions.send") {
      params.input = {
        type: "text",
        text: nodeCommand("require('node:fs').writeFileSync('expired-input.txt', 'unexpected')"),
        enter: true,
      };

      Object.defineProperty(params, "ifInput", {
        get: () => {
          clock.mockReturnValue(afterValues);
          if (snapshot.reason === "ended") {
            throw new Error("Expected a live terminal");
          }

          return snapshot.input;
        },
      });
    } else if (method === "sessions.resize") {
      params.cols = 91;

      Object.defineProperty(params, "rows", {
        get: () => {
          clock.mockReturnValue(afterValues);

          return 27;
        },
      });
    } else {
      Object.defineProperty(params, "quietMs", {
        get: () => {
          clock.mockReturnValue(afterValues);

          return 30;
        },
      });
    }

    const request = vi
      .spyOn(recorder, "request")
      .mockImplementation(async <T>(message: RecorderCall) => {
        clock.mockRestore();
        if (!("deadline" in message)) {
          throw new Error("Recording action must carry a deadline");
        }

        expect(message.deadline).toBe(afterValues + 1);

        // Deliver the real request only after its original action budget has expired.
        await new Promise((resolve) =>
          setTimeout(resolve, Math.max(0, message.deadline - Date.now() + 20)),
        );

        return original<T>(message);
      });

    try {
      const result = agent.dispatch(method, params, signal);

      if (method === "sessions.wait") {
        await expect(result).resolves.toMatchObject({ reason: "timeout" });
      } else {
        await expect(result).rejects.toMatchObject({ code: "timeout" });
      }

      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
      request.mockRestore();
    }
  }

  expect(await size()).toBe(beforeSize);

  await expect(access(join(dataDir, "expired-input.txt"))).rejects.toMatchObject({
    code: "ENOENT",
  });
}, 15000);

test("cancelling creation confirmation still creates a real running pane", async () => {
  const controller = new AbortController();

  const { agent, workspace, dataDir } = await fixture({
    observers: { changed: () => controller.abort(new AppError("cancelled", "Caller left")) },
  });

  const failure = await agent.sessions
    .create({ workspaceId: workspace.id }, controller.signal)
    .catch((error: unknown) => error);

  const session = agent.sessions.list().sessions[0]!;

  expect(failure).toMatchObject({
    code: "cancelled",
    outcome: "unknown",
    result: { sessionId: session.id },
  });

  await expect
    .poll(() => agent.sessions.list().sessions[0], pollOptions)
    .toMatchObject({ id: session.id, state: "running", webStatus: "available" });

  const { socket } = await paneIdentity(dataDir, session.id);

  expect(await tmux(socket, ["display-message", "-p", "#{pane_dead}"])).toBe("0\n");
}, 15000);

test.each(["create", "recover"] as const)(
  "close waits for an acknowledged %s before stopping its recorder and pane",
  async (action) => {
    const { agent, workspace, dataDir, signal } = await fixture();
    let sessionId = "";

    if (action === "recover") {
      const session = await agent.sessions.create({ workspaceId: workspace.id }, signal);

      sessionId = session.id;
      process.kill(agent.sessions.recorder.pid!, "SIGKILL");

      await expect
        .poll(() => agent.sessions.list().sessions[0]?.webStatus, pollOptions)
        .toBe("unavailable");
    }

    const recorder = agent.sessions.recorder;
    const original = recorder.request.bind(recorder);
    let acknowledge!: () => void;

    const acknowledged = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });

    let release!: () => void;

    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    let cancellationAcknowledged = false;
    const originalCreate = recorder.create.bind(recorder);

    const create = vi.spyOn(recorder, "create").mockImplementation((options) => {
      const operation = originalCreate(options);

      return {
        ...operation,
        cancel: async () => {
          await operation.cancel();
          cancellationAcknowledged = true;
        },
        result: operation.result.then(async (result) => {
          sessionId = options.sessionId;
          acknowledge();
          await gate;

          return result;
        }),
      };
    });

    const request = vi
      .spyOn(recorder, "request")
      .mockImplementation(async <T>(message: RecorderCall) => {
        const result = await original<T>(message);

        if (message.type === action) {
          sessionId = message.sessionId;
          acknowledge();
          await gate;
        }

        return result;
      });

    let creation: Promise<unknown> | undefined;
    let closing: Promise<void> | undefined;

    try {
      if (action === "create") {
        creation = agent.sessions.create({ workspaceId: workspace.id }, signal);
        await Promise.race([acknowledged, creation]);
      } else {
        agent.sessions.recover({ workspaceId: workspace.id, sessionId });
        await acknowledged;
      }

      const recorderPid = recorder.pid!;
      const { socket } = await paneIdentity(dataDir, sessionId);
      let closed = false;

      closing = agent.close().then(() => {
        closed = true;
      });

      await new Promise<void>((resolve) => setImmediate(resolve));
      if (process.platform === "win32" && action === "create") {
        // Windows retires this recording before waiting for its pending creation confirmation.
        await expect.poll(() => cancellationAcknowledged, pollOptions).toBe(true);

        await expect(
          original({ type: "snapshot", sessionId, options: {}, historyGap: false }),
        ).rejects.toMatchObject({
          code: "recording_unavailable",
          message: "Terminal recording is unavailable",
        });

        expect(recorder.pid).toBe(recorderPid);
        expect(() => process.kill(recorderPid, 0)).not.toThrow();
      } else {
        await expect(
          original({ type: "snapshot", sessionId, options: {}, historyGap: false }),
        ).resolves.toMatchObject({ cols: expect.any(Number), rows: expect.any(Number) });
      }

      expect(closed).toBe(false);
      expect(await tmux(socket, ["display-message", "-p", "#{pane_dead}"])).toBe("0\n");
      release();
      await creation;
      await closing;
      expect(agent.sessions.list().sessions).toEqual([]);
      expect(recorder.pid).toBeUndefined();
      expect(() => process.kill(recorderPid, 0)).toThrow();

      await expect(access(join(dataDir, "run", sessionId))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      release();
      await Promise.allSettled([creation, closing]);
      request.mockRestore();
      create.mockRestore();
    }
  },
  15000,
);

test("ordinary Shell names reserve starting records and reuse ended names", async () => {
  const { agent, workspace, signal } = await fixture();

  const created = await Promise.all(
    Array.from({ length: 3 }, () => agent.sessions.create({ workspaceId: workspace.id }, signal)),
  );

  expect(created.map((session) => session.name).sort()).toEqual(["Shell", "Shell 2", "Shell 3"]);
  const first = created.find((session) => session.name === "Shell")!;
  const second = created.find((session) => session.name === "Shell 2")!;

  await agent.sessions.end({ workspaceId: workspace.id, sessionId: first.id });
  const reused = await agent.sessions.create({ workspaceId: workspace.id }, signal);

  expect(reused.name).toBe("Shell");
  agent.sessions.rename({ workspaceId: workspace.id, sessionId: second.id }, "My task");

  expect(agent.sessions.list().sessions.find((item) => item.id === second.id)!.name).toBe(
    "My task",
  );
}, 15000);

test("real recorder captures Shell output, restores history and pastes while native copy-mode stays active", async () => {
  let output = "";
  const ready = new Set<string>();
  const consumed = new Map<string, number>();

  const { agent, workspace, dataDir, signal } = await fixture({
    observers: {
      frame: (message) => {
        if (message.type !== "frame" && message.type !== "bytes") {
          return;
        }

        if (message.type === "frame" && message.frame.type === "ready") {
          ready.add(message.attachmentId);
        }

        if (message.type === "bytes") {
          const bytes = Buffer.from(message.dataBase64, "base64");

          output += bytes.toString();
        }

        const credit = outputCredit(message);

        if (credit) {
          const count = (consumed.get(message.attachmentId) ?? 0) + credit;

          consumed.set(message.attachmentId, count);

          agent.sessions.recorder.send({
            type: "consumed",
            sessionId: session.id,
            attachmentId: message.attachmentId,
            bytes: count,
          });
        }
      },
    },
  });

  const session = await agent.sessions.create({ workspaceId: workspace.id }, signal);

  expect(session).toMatchObject({ state: "running", webStatus: "available" });

  await expect(
    agent.dispatch("workspaces.remove", { workspaceId: workspace.id }, signal),
  ).rejects.toMatchObject({ code: "busy" });

  await agent.sessions.recorder.request({
    type: "attach",
    sessionId: session.id,
    attachmentId: "first",
    historyGap: false,
    history: "retained",
  });

  await expect.poll(() => ready.has("first"), pollOptions).toBe(true);

  const input = (data: string) =>
    agent.sessions.recorder.send({
      type: "input",
      sessionId: session.id,
      attachmentId: "first",
      dataBase64: Buffer.from(data).toString("base64"),
    });

  input(nodeCommand("process.stdout.write('FIRST-OUTPUT\\n')") + "\r");
  await expect.poll(() => output.includes("FIRST-OUTPUT\r\n"), pollOptions).toBe(true);
  const identity = await paneIdentity(dataDir, session.id);

  await tmux(identity.socket, ["copy-mode", "-t", identity.paneId!]);

  agent.sessions.recorder.send({
    type: "paste",
    sessionId: session.id,
    attachmentId: "first",
    text: [
      nodeCommand("require('node:fs').writeFileSync('result.txt', process.argv[1] + '\\n')", [
        "你好",
      ]),
      nodeCommand("require('node:fs').appendFileSync('result.txt', 'SECOND\\n')"),
    ].join("\n"),
  });

  input("\r");

  await expect
    .poll(() => readFile(join(dataDir, "result.txt")), pollOptions)
    .toEqual(Buffer.from("你好\nSECOND\n"));

  expect(
    (
      await tmux(identity.socket, [
        "display-message",
        "-p",
        "-t",
        identity.paneId!,
        "#{pane_in_mode}",
      ])
    ).trim(),
  ).toBe("1");

  agent.sessions.recorder.detach(session.id, "first");
  output = "";

  await agent.sessions.recorder.request({
    type: "attach",
    sessionId: session.id,
    attachmentId: "second",
    historyGap: false,
    history: "retained",
  });

  await expect.poll(() => ready.has("second"), pollOptions).toBe(true);
  expect(output).toContain("FIRST-OUTPUT");
  await agent.sessions.end({ workspaceId: workspace.id, sessionId: session.id });
  expect(agent.sessions.list().sessions).toEqual([]);
}, 15000);

// The unmanaged server fixture launches /bin/sleep without the Windows job/server prestart.
test.skipIf(process.platform === "win32")(
  "recorder death keeps the same task, and agent stop only ends its registered tmux servers",
  async () => {
    const { agent, workspace, dataDir, signal } = await fixture();
    const outsider = join(dataDir, "unmanaged.sock");

    await tmux(outsider, ["new-session", "-d", "-s", "unmanaged", "/bin/sleep", "60"]);
    cleanups.push(() => tmux(outsider, ["kill-server"]).catch(() => {}));
    const session = await agent.sessions.create({ workspaceId: workspace.id }, signal);
    const identity = await paneIdentity(dataDir, session.id);

    const pane = () =>
      tmux(identity.socket, [
        "display-message",
        "-p",
        "-t",
        identity.paneId!,
        "#{pane_pid} #{pane_dead}",
      ]);

    const before = await pane();

    process.kill(agent.sessions.recorder.pid!, "SIGKILL");

    await expect
      .poll(
        () =>
          agent.sessions.list().sessions.find((item) => item.id === session.id)!.webStatus ===
          "unavailable",
        pollOptions,
      )
      .toBe(true);

    expect(await pane()).toBe(before);

    expect(agent.sessions.list().sessions.find((item) => item.id === session.id)!.historyGap).toBe(
      true,
    );

    await agent.close();
    expect(agent.sessions.list().sessions).toEqual([]);
    await expect(tmux(outsider, ["has-session", "-t", "unmanaged"])).resolves.toBe("");
  },
  15000,
);

test("creation cancellation remains queryable, immediate end cleans up, and short commands leave no sessions", async () => {
  const controller = new AbortController();

  const { agent, workspace, signal } = await fixture({
    observers: {
      changed: () => controller.abort(new AppError("cancelled", "Caller left")),
    },
  });

  const interrupted = await agent.sessions
    .create({ workspaceId: workspace.id }, controller.signal)
    .catch((error: unknown) => error);

  const pending = agent.sessions.list().sessions[0]!;

  expect(pending).toBeDefined();
  expect(interrupted).toMatchObject({ outcome: "unknown", result: { sessionId: pending.id } });
  await agent.sessions.end({ workspaceId: workspace.id, sessionId: pending.id });
  expect(agent.sessions.list().sessions).toEqual([]);

  const shortcut = await agent.metadata.putShortcut({
    name: "Short",
    command: nodeCommand("process.stdout.write('short')") + "; exit 17",
  });

  await agent.sessions
    .create({ workspaceId: workspace.id, shortcutId: shortcut.id }, signal)
    .catch((error: unknown) => {
      expect(error).toMatchObject({ outcome: "unknown" });
    });

  await expect.poll(() => agent.sessions.list().sessions.length === 0, pollOptions).toBe(true);

  const results = await Promise.allSettled(
    Array.from({ length: 5 }, () => agent.sessions.create({ workspaceId: workspace.id }, signal)),
  );

  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(3);
  expect(agent.sessions.list().sessions).toHaveLength(3);
}, 15000);

test("workspace removal and terminal creation cannot both succeed", async () => {
  const { agent, workspace, signal } = await fixture();

  const results = await Promise.allSettled([
    agent.dispatch("workspaces.remove", { workspaceId: workspace.id }, signal),
    agent.sessions.create({ workspaceId: workspace.id }, signal),
  ]);

  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  for (const session of agent.sessions.list().sessions) {
    expect(agent.metadata.workspace(session.workspaceId)).toBeDefined();
  }
});

test("recorder death exits the old control client and recovery restores input and output", async () => {
  let output = "";
  let ready = false;
  let consumed = 0;

  const { agent, workspace, dataDir, signal } = await fixture({
    observers: {
      frame: (message) => {
        if (message.type !== "frame" && message.type !== "bytes") {
          return;
        }

        if (message.type === "frame" && message.frame.type === "ready") {
          ready = true;
        }

        if (message.type === "bytes") {
          const data = Buffer.from(message.dataBase64, "base64");

          output += data.toString();
        }

        const credit = outputCredit(message);

        if (credit) {
          consumed += credit;

          agent.sessions.recorder.send({
            type: "consumed",
            sessionId: session.id,
            attachmentId: "recovered",
            bytes: consumed,
          });
        }
      },
    },
  });

  const session = await agent.sessions.create({ workspaceId: workspace.id }, signal);
  const identity = await paneIdentity(dataDir, session.id);

  const pane = () =>
    tmux(identity.socket, [
      "display-message",
      "-p",
      "-t",
      identity.paneId!,
      "#{pane_id} #{window_id} #{pane_pid} #{pane_width} #{pane_height}",
    ]);

  await tmux(identity.socket, [
    "send-keys",
    "-l",
    process.platform === "win32"
      ? "[System.IO.File]::WriteAllText('recovered.txt', 'RECOVERED')"
      : "printf '%s' RECOVERED > recovered.txt",
  ]);

  await tmux(identity.socket, [
    "set-buffer",
    "-b",
    "user-copy",
    "keep",
    ";",
    "set-buffer",
    "-b",
    "kiteline-web-input",
    "stale",
  ]);

  const before = await pane();
  const controlRunning = await observeControlProcess(identity.socket);

  expect(await controlRunning()).toBe(true);
  process.kill(agent.sessions.recorder.pid!, "SIGKILL");

  await expect
    .poll(
      () =>
        agent.sessions.list().sessions.find((item) => item.id === session.id)!.webStatus ===
        "unavailable",
      pollOptions,
    )
    .toBe(true);

  await expect.poll(controlRunning, pollOptions).toBe(false);

  expect(
    agent.sessions.recover({ workspaceId: workspace.id, sessionId: session.id }).webStatus,
  ).toBe("recovering");

  expect(
    agent.sessions.recover({ workspaceId: workspace.id, sessionId: session.id }).webStatus,
  ).toBe("recovering");

  await expect
    .poll(
      () =>
        agent.sessions.list().sessions.find((item) => item.id === session.id)!.webStatus !==
        "recovering",
      pollOptions,
    )
    .toBe(true);

  expect(agent.sessions.list().sessions.find((item) => item.id === session.id)!).toMatchObject({
    webStatus: "available",
    historyGap: true,
  });

  expect(await pane()).toBe(before);
  expect(await tmux(identity.socket, ["show-buffer", "-b", "user-copy"])).toBe("keep");

  await expect(
    tmux(identity.socket, ["show-buffer", "-b", "kiteline-web-input"]),
  ).rejects.toThrow();

  await agent.sessions.recorder.request({
    type: "attach",
    sessionId: session.id,
    attachmentId: "recovered",
    historyGap: true,
    history: "retained",
  });

  await expect.poll(() => ready, pollOptions).toBe(true);
  expect(output.replaceAll("\x1b[0m", "").replaceAll("\r\n", "")).toContain("recovered.txt");

  agent.sessions.recorder.send({
    type: "input",
    sessionId: session.id,
    attachmentId: "recovered",
    dataBase64: Buffer.from("\r").toString("base64"),
  });

  await expect
    .poll(
      async () =>
        (await readFile(join(dataDir, "recovered.txt"), "utf8").catch(() => "")) === "RECOVERED",
      pollOptions,
    )
    .toBe(true);

  output = "";

  const command = nodeCommand(
    "require('node:fs').writeFileSync('new-input.txt', 'NEW-INPUT'); console.log('NEW-' + 'OUTPUT')",
  );

  agent.sessions.recorder.send({
    type: "input",
    sessionId: session.id,
    attachmentId: "recovered",
    dataBase64: Buffer.from(command + "\r").toString("base64"),
  });

  await expect
    .poll(() => readFile(join(dataDir, "new-input.txt"), "utf8"), pollOptions)
    .toBe("NEW-INPUT");

  await expect.poll(() => output, pollOptions).toContain("NEW-OUTPUT");
  await agent.sessions.redraw({ workspaceId: workspace.id, sessionId: session.id });
  expect(await pane()).toBe(before);
  await agent.sessions.end({ workspaceId: workspace.id, sessionId: session.id });
  expect(agent.sessions.list().sessions).toEqual([]);
}, 15000);

test("control client death makes recording unavailable and recovery keeps the same pane", async () => {
  const { agent, workspace, dataDir, signal } = await fixture();
  const session = await agent.sessions.create({ workspaceId: workspace.id }, signal);
  const target = { workspaceId: workspace.id, sessionId: session.id };
  const { socket } = await paneIdentity(dataDir, session.id);
  const pane = () => tmux(socket, ["display-message", "-p", "#{pane_id} #{pane_pid} #{pane_dead}"]);
  const before = await pane();
  const controlPid = await controlProcessPid(socket);

  process.kill(controlPid, "SIGTERM");

  await expect
    .poll(() => agent.sessions.list().sessions[0]?.webStatus, pollOptions)
    .toBe("unavailable");

  agent.sessions.recover(target);

  await expect
    .poll(() => agent.sessions.list().sessions[0]?.webStatus, pollOptions)
    .toBe("available");

  expect(await pane()).toBe(before);
  await agent.sessions.end(target);
  expect(agent.sessions.list().sessions).toEqual([]);
}, 15000);

test.skipIf(process.platform === "win32")(
  "recorder shutdown preserves a specific recording fault and reports exit to other live sessions",
  async (): Promise<void> => {
    const { agent, workspace, dataDir, signal } = await fixture();
    const stalled: Session = await agent.sessions.create({ workspaceId: workspace.id }, signal);
    const live: Session = await agent.sessions.create({ workspaceId: workspace.id }, signal);
    const { socket } = await paneIdentity(dataDir, stalled.id);
    const serverPid: number = Number(await tmux(socket, ["display-message", "-p", "#{pid}"]));
    const shutdownDeadlineMs: number = 10_000;
    const recorderPid: number | undefined = agent.sessions.recorder.pid;

    assert(recorderPid !== undefined);
    process.kill(serverPid, "SIGSTOP");
    try {
      process.kill(recorderPid, "SIGTERM");

      await expect
        .poll((): number | undefined => agent.sessions.recorder.pid, {
          timeout: shutdownDeadlineMs,
        })
        .toBeUndefined();
    } finally {
      process.kill(serverPid, "SIGCONT");
    }

    expect(agent.sessions.list().sessions).toMatchObject([
      {
        id: stalled.id,
        webReason: "tmux exit check timed out while closing the recording",
        historyGap: true,
      },
      { id: live.id, webReason: "Terminal recorder exited with code 0", historyGap: true },
    ]);
  },
  15_000,
);

// This fixture suspends the recorder with SIGSTOP before killing it.
test.skipIf(process.platform === "win32")(
  "recorder exit fails pending snapshot and wait requests while send remains unknown",
  async () => {
    const { agent, workspace, signal } = await fixture();
    const session = await agent.sessions.create({ workspaceId: workspace.id }, signal);
    const target = { workspaceId: workspace.id, sessionId: session.id };
    const pid = agent.sessions.recorder.pid!;

    process.kill(pid, "SIGSTOP");

    const pending = Promise.all(
      [
        agent.dispatch("sessions.snapshot", target, signal),
        agent.dispatch("sessions.wait", { ...target, timeoutMs: 8000 }, signal),
        agent.dispatch("sessions.send", { ...target, input: { type: "text", text: "x" } }, signal),
      ].map((operation) =>
        operation.then(
          (result) => ({ outcome: "succeeded", result }),
          (error: unknown) => errorReply("test", error),
        ),
      ),
    );

    await new Promise<void>((resolve) => setImmediate(resolve));
    process.kill(pid, "SIGKILL");

    expect(await pending).toMatchObject([
      { outcome: "failed", error: { code: "recording_unavailable" } },
      { outcome: "failed", error: { code: "recording_unavailable" } },
      { outcome: "unknown", error: { code: "recording_unavailable" } },
    ]);
  },
);

// This fixture suspends the recorder with SIGSTOP to force request timeouts.
test.skipIf(process.platform === "win32").each(["sessions.snapshot", "sessions.wait"] as const)(
  "%s keeps an unacknowledged recorder timeout unknown",
  async (method) => {
    const { agent, workspace, signal } = await fixture();
    const session = await agent.sessions.create({ workspaceId: workspace.id }, signal);
    const target = { workspaceId: workspace.id, sessionId: session.id };
    const pid = agent.sessions.recorder.pid!;

    Object.assign(limits, interactionTimeoutOverrides.stalled);
    process.kill(pid, "SIGSTOP");
    try {
      const failure = await agent.dispatch(method, target, signal).catch((error: unknown) => error);

      expect(errorReply("test", failure)).toMatchObject({
        outcome: "unknown",
        error: { code: "timeout" },
      });
    } finally {
      process.kill(pid, "SIGKILL");
    }
  },
);

// This fixture suspends real recorder processes with SIGSTOP.
test.skipIf(process.platform === "win32")(
  "an unresponsive recorder cannot leave a phantom creation or block agent shutdown",
  async () => {
    const { agent, workspace, signal } = await fixture();

    await agent.sessions.create({ workspaceId: workspace.id }, signal);
    Object.assign(limits, interactionTimeoutOverrides.stalled);
    process.kill(agent.sessions.recorder.pid!, "SIGSTOP");

    await expect(
      agent.sessions.create({ workspaceId: workspace.id }, signal),
    ).rejects.toMatchObject({
      outcome: "unknown",
    });

    expect(agent.sessions.list().sessions.some((item) => item.state === "starting")).toBe(true);
    process.kill(agent.sessions.recorder.pid!, "SIGKILL");
    await expect.poll(() => agent.sessions.list().sessions.length === 1, pollOptions).toBe(true);
    Object.assign(limits, { interactionTimeout: originalInteractionTimeout });
    const session = await agent.sessions.create({ workspaceId: workspace.id }, signal);

    expect(session.webStatus).toBe("available");
    Object.assign(limits, interactionTimeoutOverrides.stalled);
    process.kill(agent.sessions.recorder.pid!, "SIGSTOP");

    const redraw = agent
      .dispatch("sessions.redraw", { workspaceId: workspace.id, sessionId: session.id }, signal)
      .catch((error: unknown) => error);

    await new Promise<void>((resolve) => setImmediate(resolve));
    const originalForceKillMs: number = recorderShutdown.agentForceKillMs;

    recorderShutdown.agentForceKillMs = interactionTimeoutOverrides.stalled.interactionTimeout;
    try {
      await agent.close();
    } finally {
      recorderShutdown.agentForceKillMs = originalForceKillMs;
    }

    expect(await redraw).toMatchObject({
      code: "recording_unavailable",
      message: "Terminal recorder exited with signal SIGKILL",
      outcome: "unknown",
    });

    expect(agent.sessions.list().sessions).toEqual([]);
  },
  10000,
);

// This fixture suspends the recorder with SIGSTOP to force an end timeout.
test.skipIf(process.platform === "win32")(
  "a failed end does not permanently block recovery of a surviving task",
  async () => {
    const { agent, workspace, signal } = await fixture();
    const session = await agent.sessions.create({ workspaceId: workspace.id }, signal);

    Object.assign(limits, interactionTimeoutOverrides.stalled);
    process.kill(agent.sessions.recorder.pid!, "SIGSTOP");

    await expect(
      agent.sessions.end({ workspaceId: workspace.id, sessionId: session.id }),
    ).rejects.toMatchObject({
      outcome: "unknown",
    });

    process.kill(agent.sessions.recorder.pid!, "SIGKILL");

    await expect
      .poll(
        () =>
          agent.sessions.list().sessions.find((item) => item.id === session.id)!.webStatus ===
          "unavailable",
        pollOptions,
      )
      .toBe(true);

    Object.assign(limits, interactionTimeoutOverrides.recovery);

    expect(
      agent.sessions.recover({ workspaceId: workspace.id, sessionId: session.id }).webStatus,
    ).toBe("recovering");

    await expect
      .poll(
        () =>
          agent.sessions.list().sessions.find((item) => item.id === session.id)!.webStatus !==
          "recovering",
        pollOptions,
      )
      .toBe(true);

    expect(agent.sessions.list().sessions.find((item) => item.id === session.id)!.webStatus).toBe(
      "available",
    );
  },
  10000,
);

// This fixture uses SIGSTOP/SIGCONT to delay creation in the recorder.
test.skipIf(process.platform === "win32")(
  "a timed-out creation stays registered while missing and later recovers the actual late pane",
  async () => {
    const { agent, workspace, dataDir, signal } = await fixture();

    await agent.sessions.create({ workspaceId: workspace.id }, signal);
    const recorderPid = agent.sessions.recorder.pid!;

    Object.assign(limits, interactionTimeoutOverrides.stalled);
    process.kill(recorderPid, "SIGSTOP");
    let paused = true;
    const actualTmux = terminalNode.tmux;
    let inspection: ReturnType<typeof vi.spyOn> | undefined;

    try {
      const failure = await agent.sessions
        .create({ workspaceId: workspace.id }, signal)
        .catch((error: unknown) => error);

      expect(failure).toMatchObject({
        outcome: "unknown",
        result: { sessionId: expect.any(String) },
      });

      const id = (failure as { result: { sessionId: string } }).result.sessionId;
      const socket = join(dataDir, "run", id, "tmux.sock");
      let missingInspections = 0;

      inspection = vi.spyOn(terminalNode, "tmux").mockImplementation(async (...args) => {
        try {
          return await actualTmux(...args);
        } catch (error) {
          if (args[0] === socket && args[1][0] === "list-panes") {
            expect(terminalNode.tmuxServerMissing(error)).toBe(true);
            missingInspections++;
          }

          throw error;
        }
      });

      await expect.poll(() => missingInspections, pollOptions).toBeGreaterThan(0);

      expect(agent.sessions.list().sessions.find((item) => item.id === id)).toMatchObject({
        state: "starting",
        webStatus: "unavailable",
      });

      process.kill(recorderPid, "SIGCONT");
      paused = false;

      await expect
        .poll(
          () => actualTmux(socket, ["list-panes", "-F", "#{pane_dead}"]).catch(() => ""),
          pollOptions,
        )
        .toBe("0\n");

      const paneBefore = await actualTmux(socket, [
        "display-message",
        "-p",
        "#{pane_id} #{window_id} #{pane_pid} #{pane_width} #{pane_height}",
      ]);

      await expect
        .poll(
          () => agent.sessions.list().sessions.find((item) => item.id === id)?.state,
          pollOptions,
        )
        .toBe("running");

      expect(agent.sessions.list().sessions.find((item) => item.id === id)?.webStatus).toBe(
        "unavailable",
      );

      Object.assign(limits, interactionTimeoutOverrides.recovery);
      agent.sessions.recover({ workspaceId: workspace.id, sessionId: id });

      await expect
        .poll(
          () => agent.sessions.list().sessions.find((item) => item.id === id)?.webStatus,
          pollOptions,
        )
        .toBe("available");

      expect(
        await actualTmux(socket, [
          "display-message",
          "-p",
          "#{pane_id} #{window_id} #{pane_pid} #{pane_width} #{pane_height}",
        ]),
      ).toBe(paneBefore);

      await agent.sessions.end({ workspaceId: workspace.id, sessionId: id });
    } finally {
      inspection?.mockRestore();
      if (paused) {
        process.kill(recorderPid, "SIGCONT");
      }
    }
  },
  15000,
);

// This fixture uses SIGSTOP/SIGCONT to delay the ended notification.
test.skipIf(process.platform === "win32")(
  "a dead pane clears a timed-out creation after its delayed end stream drains",
  async () => {
    const delayedEnd: DelayedRecorderEnd = { sessionId: "" };
    const { agent, workspace, dataDir, signal } = await fixture({ delayedEnd });

    await agent.sessions.create({ workspaceId: workspace.id }, signal);

    const shortcut = await agent.metadata.putShortcut({
      name: "Late short",
      command: "printf late-dead; exit 19",
    });

    const recorder = agent.sessions.recorder;
    const recorderPid = recorder.pid!;
    const originalRequest = recorder.request.bind(recorder);
    let releaseTimeout!: () => void;
    const timeoutRelease = new Promise<void>((resolve) => (releaseTimeout = resolve));
    let timeout: unknown;
    let targetId = "";

    recorder.request = async <T>(message: RecorderCall): Promise<T> => {
      if (message.type !== "create") {
        return originalRequest<T>(message);
      }

      targetId = message.sessionId;
      delayedEnd.sessionId = targetId;
      try {
        return await originalRequest<T>(message);
      } catch (error) {
        timeout = error;
        await timeoutRelease;
        throw error;
      }
    };

    Object.assign(limits, interactionTimeoutOverrides.stalled);
    process.kill(recorderPid, "SIGSTOP");
    let paused = true;

    const creation = agent.sessions.create(
      { workspaceId: workspace.id, shortcutId: shortcut.id },
      signal,
    );

    void creation.catch(() => {});
    try {
      await expect
        .poll(() => timeout, pollOptions)
        .toMatchObject({ code: "timeout", outcome: "unknown" });

      process.kill(recorderPid, "SIGCONT");
      paused = false;

      await expect
        .poll(() => delayedEnd.message, pollOptions)
        .toMatchObject({ sessionId: targetId, result: { exitCode: 19 } });

      expect(
        await tmux(join(dataDir, "run", targetId, "tmux.sock"), [
          "list-panes",
          "-a",
          "-F",
          "#{pane_id} #{window_id} #{pane_dead} #{pane_dead_status}",
        ]),
      ).toMatch(/^%\d+ @\d+ 1 19\n$/);

      expect(agent.sessions.list().sessions.find((item) => item.id === targetId)?.state).toBe(
        "starting",
      );

      releaseTimeout();

      await expect
        .poll(
          () =>
            delayedEnd.queued?.some((line) => {
              const message: RecorderMessage = JSON.parse(line.toString());

              return (
                message.type === "reply" &&
                message.reply.outcome === "failed" &&
                message.reply.error.code === "recording_unavailable"
              );
            }),
          pollOptions,
        )
        .toBe(true);

      expect(agent.sessions.list().sessions.some((item) => item.id === targetId)).toBe(true);
      delayedEnd.release?.();
      await expect(creation).rejects.toBe(timeout);
      expect(agent.sessions.list().sessions.some((item) => item.id === targetId)).toBe(false);

      expect(
        await agent.sessions.snapshot({ workspaceId: workspace.id, sessionId: targetId }),
      ).toMatchObject({ reason: "ended", exitCode: 19, explicit: false });
    } finally {
      if (paused) {
        process.kill(recorderPid, "SIGCONT");
      }

      releaseTimeout();
      delayedEnd.release?.();
      await creation.catch(() => {});
      recorder.request = originalRequest;
    }
  },
  15000,
);

test.skipIf(process.platform === "win32")(
  "end without a recorder stays unconfirmed if both the tmux command and inspection time out",
  async (): Promise<void> => {
    const tmuxTimeoutMs: number = 300;
    const { agent, workspace, dataDir, signal } = await fixture({ rpcTimeout: tmuxTimeoutMs });
    const session: Session = await agent.sessions.create({ workspaceId: workspace.id }, signal);
    const { socket } = await paneIdentity(dataDir, session.id);
    const serverPid: number = Number(await tmux(socket, ["display-message", "-p", "#{pid}"]));
    const recorderPid: number | undefined = agent.sessions.recorder.pid;

    assert(recorderPid !== undefined);
    process.kill(recorderPid, "SIGKILL");

    await expect
      .poll((): number | undefined => agent.sessions.recorder.pid, pollOptions)
      .toBeUndefined();

    expect(serverPid).toBeGreaterThan(0);
    process.kill(serverPid, "SIGSTOP");
    try {
      await expect(agent.sessions.end({ sessionId: session.id })).rejects.toMatchObject({
        code: "timeout",
        outcome: "unknown",
      });

      expect(agent.sessions.list().sessions).toMatchObject([{ id: session.id }]);
    } finally {
      process.kill(serverPid, "SIGCONT");
    }
  },
);

// This fixture uses SIGSTOP/SIGCONT on the POSIX tmux server PID.
test.skipIf(process.platform === "win32")(
  "session cleanup preserves a live pane after kill failure and reports an inspection timeout",
  async () => {
    const { agent, workspace, dataDir, signal } = await fixture({ rpcTimeout: 200 });
    const session = await agent.sessions.create({ workspaceId: workspace.id }, signal);
    const { socket } = await paneIdentity(dataDir, session.id);
    const serverPid = Number((await tmux(socket, ["display-message", "-p", "#{pid}"])).trim());

    const pane = (): Promise<string> =>
      tmux(socket, ["display-message", "-p", "#{pane_id} #{pane_pid} #{pane_dead}"]);

    const before = await pane();

    process.kill(agent.sessions.recorder.pid!, "SIGKILL");

    await expect
      .poll(
        () => agent.sessions.list().sessions.find((item) => item.id === session.id)?.webStatus,
        pollOptions,
      )
      .toBe("unavailable");

    let pauseInspection = false;
    let paused = false;
    let held = false;
    let killFailure: unknown;
    const actualKill = terminalNode.killTerminalServer;

    const killInjection = vi
      .spyOn(terminalNode, "killTerminalServer")
      .mockImplementation(async (...args) => {
        if (args[0] !== socket) {
          return actualKill(...args);
        }

        await rename(socket, socket + ".held");
        held = true;
        try {
          return await actualKill(...args);
        } catch (error) {
          killFailure = error;
          throw error;
        } finally {
          await rename(socket + ".held", socket);
          held = false;
          if (pauseInspection) {
            process.kill(serverPid, "SIGSTOP");
            paused = true;
          }
        }
      });

    const resumeServer = (): void => {
      if (paused) {
        process.kill(serverPid, "SIGCONT");
        paused = false;
      }
    };

    try {
      const liveFailure = await agent.sessions
        .end({ workspaceId: workspace.id, sessionId: session.id })
        .catch((error: unknown) => error);

      expect(liveFailure).toBe(killFailure);
      expect(liveFailure).toMatchObject({ code: "command_failed" });
      expect(await pane()).toBe(before);
      expect(agent.sessions.list().sessions.some((item) => item.id === session.id)).toBe(true);
      pauseInspection = true;

      // A stalled inspection must settle without the server releasing its copy of the pipes.
      const rescue: NodeJS.Timeout = setTimeout(resumeServer, pollOptions.timeout);

      try {
        const inspectionFailure: unknown = await agent.sessions
          .end({ workspaceId: workspace.id, sessionId: session.id })
          .catch((error: unknown): unknown => error);

        expect(inspectionFailure).toMatchObject({ name: "AbortError" });
        expect(terminalNode.tmuxServerMissing(inspectionFailure)).toBe(false);
        expect(paused).toBe(true);
      } finally {
        clearTimeout(rescue);
        resumeServer();
      }

      expect(await pane()).toBe(before);
      expect(agent.sessions.list().sessions.some((item) => item.id === session.id)).toBe(true);
    } finally {
      killInjection.mockRestore();

      if (held) {
        await rename(socket + ".held", socket);
      }
    }

    await agent.sessions.end({ workspaceId: workspace.id, sessionId: session.id });
    expect(agent.sessions.list().sessions).toEqual([]);
  },
  15000,
);

// This fixture renames a Unix socket and checks tmux process identity through /proc.
test.skipIf(process.platform === "win32")(
  "a failed tmux kill marks the session unavailable and can recover the same live task",
  async () => {
    let ended = false;
    let ready = false;
    let consumed = 0;
    let output = "";

    const { agent, workspace, dataDir, signal } = await fixture({
      observers: {
        frame: (message) => {
          if (message.type === "ended") {
            ended = true;
          }

          if (message.type !== "frame" && message.type !== "bytes") {
            return;
          }

          if (message.type === "frame" && message.frame.type === "ready") {
            ready = true;
          }

          if (message.type === "bytes") {
            const bytes = Buffer.from(message.dataBase64, "base64");

            output += bytes.toString();
          }

          const credit = outputCredit(message);

          if (credit) {
            consumed += credit;

            agent.sessions.recorder.send({
              type: "consumed",
              sessionId: session.id,
              attachmentId: "after-kill",
              bytes: consumed,
            });
          }
        },
      },
    });

    const session = await agent.sessions.create({ workspaceId: workspace.id }, signal);
    const identity = await paneIdentity(dataDir, session.id);

    const serverPid = Number(
      (await tmux(identity.socket, ["display-message", "-p", "#{pid}"])).trim(),
    );

    const processStart = async () => {
      const value = await readFile(`/proc/${serverPid}/stat`, "utf8").catch(() => "");

      return value.slice(value.lastIndexOf(")") + 2).split(" ")[19];
    };

    const started = await processStart();
    let held = false;

    const restoreSocket = async () => {
      if (held) {
        await rename(identity.socket + ".held", identity.socket);
        held = false;
      }
    };

    const stopOwned = async () => {
      if (started && (await processStart()) === started) {
        try {
          process.kill(serverPid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
            throw error;
          }
        }
      }
    };

    cleanups.push(async () => {
      try {
        await restoreSocket();
        await tmux(identity.socket, ["kill-server"]).catch(() => {});
      } finally {
        await stopOwned();
      }
    });

    const pane = () => tmux(identity.socket, ["display-message", "-p", "#{pane_pid} #{pane_dead}"]);
    const before = await pane();

    await rename(identity.socket, identity.socket + ".held");
    held = true;
    try {
      await expect(
        agent.sessions.end({ workspaceId: workspace.id, sessionId: session.id }),
      ).rejects.toMatchObject({
        code: "command_failed",
      });
    } finally {
      await restoreSocket();
    }

    expect(ended).toBe(false);

    expect(agent.sessions.list().sessions.find((item) => item.id === session.id)!).toMatchObject({
      webStatus: "unavailable",
      historyGap: true,
    });

    expect(await pane()).toBe(before);

    expect(
      agent.sessions.recover({ workspaceId: workspace.id, sessionId: session.id }).webStatus,
    ).toBe("recovering");

    await expect
      .poll(
        () =>
          agent.sessions.list().sessions.find((item) => item.id === session.id)!.webStatus !==
          "recovering",
        pollOptions,
      )
      .toBe(true);

    expect(agent.sessions.list().sessions.find((item) => item.id === session.id)!.webStatus).toBe(
      "available",
    );

    expect(await pane()).toBe(before);

    await agent.sessions.recorder.request({
      type: "attach",
      sessionId: session.id,
      attachmentId: "after-kill",
      historyGap: true,
      history: "retained",
    });

    await expect.poll(() => ready, pollOptions).toBe(true);

    agent.sessions.recorder.send({
      type: "input",
      sessionId: session.id,
      attachmentId: "after-kill",
      dataBase64: Buffer.from("printf 'AFTER-KILL\\n' | tee survived.txt\r").toString("base64"),
    });

    await expect
      .poll(
        async () =>
          output.includes("AFTER-KILL\r\n") &&
          (await readFile(join(dataDir, "survived.txt"), "utf8").catch(() => "")) ===
            "AFTER-KILL\n",
        pollOptions,
      )
      .toBe(true);

    await agent.sessions.end({ workspaceId: workspace.id, sessionId: session.id });
    expect(agent.sessions.list().sessions).toEqual([]);
  },
  15000,
);

test("long OSC reports are bounded before Agent control delivery without losing later reports", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });

  await once(server, "listening");

  cleanups.push(async () => {
    for (const peer of server.clients) {
      peer.terminate();
    }

    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const received: Extract<AgentEvent, { type: "terminal.notice" }>[] = [];

  const connected = new Promise<WebSocket>((resolve) => {
    server.once("connection", (peer) => {
      peer.on("message", (data) => {
        const message = JSON.parse(data.toString());

        if (message.type === "terminal.notice") {
          received.push(message);
        }
      });

      resolve(peer);
    });
  });

  const observedSizes: number[] = [];

  const { agent, workspace, dataDir, signal } = await fixture({
    server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    observers: { notice: (message) => observedSizes.push(Buffer.byteLength(message.notice.body)) },
  });

  await agent.start();
  const peer = await connected;

  const session = await agent.sessions.create(
    { workspaceId: workspace.id, name: "Budget source" },
    signal,
  );

  const body = "x".repeat(300_000);
  const path = join(dataDir, "control-budget.bin");

  await writeFile(path, `\x1b]9;${body}\x07\x1b]9;after budget\x07`);
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});

  const print = (command: string) =>
    agent.dispatch(
      "sessions.send",
      {
        workspaceId: workspace.id,
        sessionId: session.id,
        input: { type: "text", text: command, enter: true },
      },
      signal,
    );

  try {
    await print(
      nodeCommand("process.stdout.write(require('node:fs').readFileSync(process.argv[1]))", [path]),
    );

    await expect.poll(() => observedSizes, pollOptions).toEqual([2048, "after budget".length]);
    expect(logged).not.toHaveBeenCalled();

    await expect
      .poll(() => received, pollOptions)
      .toEqual([
        {
          type: "terminal.notice",
          workspaceId: workspace.id,
          sessionId: session.id,
          name: "Budget source",
          notice: { title: "", body: "x".repeat(2048) },
        },
        {
          type: "terminal.notice",
          workspaceId: workspace.id,
          sessionId: session.id,
          name: "Budget source",
          notice: { title: "", body: "after budget" },
        },
      ]);

    const closed = once(peer, "close");

    peer.close(4001, "connection_replaced");
    await closed;
    logged.mockClear();
    await print(nodeCommand("process.stdout.write('\\x1b]9;after disconnect\\x07')"));

    await expect
      .poll(() => logged.mock.calls, pollOptions)
      .toContainEqual([`Terminal report dropped for ${session.id}: server unavailable`]);

    expect(received).toHaveLength(2);

    expect(agent.sessions.list().sessions[0]).toMatchObject({
      id: session.id,
      webStatus: "available",
    });
  } finally {
    logged.mockRestore();
  }
}, 15000);

test("unattached terminal reports retain real source identity and survive an oversized report", async () => {
  const reports: Extract<AgentEvent, { type: "terminal.notice" }>[] = [];

  const { agent, workspace, dataDir, signal } = await fixture({
    observers: { notice: (report) => reports.push(report) },
  });

  const session = await agent.sessions.create(
    { workspaceId: workspace.id, name: "Actual source" },
    signal,
  );

  const body = Buffer.from("Con\u202efirm?").toString("base64");
  const path = join(dataDir, "reports.bin");

  await writeFile(
    path,
    `\x1b]9;\uFEFF\u061cfi\u202erst\x07\x1b]9;${"x".repeat(limits.controlMessageBytes)}\x07\x1b]7501;state=blocked:app=unrelated:id=another/source:msg=${body}\x07NOTICE_END\r\n`,
  );

  await agent.dispatch(
    "sessions.send",
    {
      workspaceId: workspace.id,
      sessionId: session.id,
      input: {
        type: "text",
        text: nodeCommand(
          "process.stdout.write(require('node:fs').readFileSync(process.argv[1]))",
          [path],
        ),
        enter: true,
      },
    },
    signal,
  );

  await expect
    .poll(() => reports, pollOptions)
    .toEqual([
      {
        type: "terminal.notice",
        workspaceId: workspace.id,
        sessionId: session.id,
        name: "Actual source",
        // xterm removes U+FEFF before the notice reaches the limiter.
        notice: { title: "", body: "first" },
      },
      {
        type: "terminal.notice",
        workspaceId: workspace.id,
        sessionId: session.id,
        name: "Actual source",
        notice: { title: "", body: "x".repeat(2048) },
      },
      {
        type: "terminal.notice",
        workspaceId: workspace.id,
        sessionId: session.id,
        name: "Actual source",
        notice: { title: "", body: "Confirm?", state: "blocked" },
      },
    ]);

  const snapshot = await agent.dispatch(
    "sessions.snapshot",
    { workspaceId: workspace.id, sessionId: session.id },
    signal,
  );

  expect(JSON.stringify(snapshot)).toContain("NOTICE_END");

  expect(agent.sessions.list().sessions.find((item) => item.id === session.id)!.webStatus).toBe(
    "available",
  );

  process.kill(agent.sessions.recorder.pid!, "SIGKILL");

  await expect
    .poll(
      () => agent.sessions.list().sessions.find((item) => item.id === session.id)!.webStatus,
      pollOptions,
    )
    .toBe("unavailable");

  agent.sessions.recover({ workspaceId: workspace.id, sessionId: session.id });

  await expect
    .poll(
      () => agent.sessions.list().sessions.find((item) => item.id === session.id)!.webStatus,
      pollOptions,
    )
    .toBe("available");

  expect(reports).toHaveLength(3);
}, 15000);

test("program records keep small summaries, recover unknown and drain output before ended", async () => {
  const changed: string[] = [];

  const streams = new Map<
    string,
    { data: string; dataAtEnd?: string; credit: number; ready: boolean; ended: boolean }
  >();

  let sessionId = "";

  const { agent, workspace, dataDir, signal } = await fixture({
    observers: {
      changed: (workspaceId) => changed.push(workspaceId),
      frame: (message) => {
        if (message.type !== "bytes" && message.type !== "frame") {
          return;
        }

        const stream = streams.get(message.attachmentId);

        if (!stream) {
          return;
        }

        if (message.type === "bytes") {
          stream.data += Buffer.from(message.dataBase64, "base64").toString();
        } else if (message.frame.type === "ready") {
          stream.ready = true;
        } else if (message.frame.type === "ended") {
          stream.ended = true;
          stream.dataAtEnd = stream.data;
        }

        stream.credit += outputCredit(message);

        agent.sessions.recorder.send({
          type: "consumed",
          sessionId,
          attachmentId: message.attachmentId,
          bytes: stream.credit,
        });
      },
    },
  });

  const program = join(dataDir, "program-status.mjs");

  await writeFile(
    program,
    String.raw`
      process.stdin.setRawMode(true);
      process.stdin.resume();
      const report = (body) => process.stdout.write("\x1b]7501;" + body + "\x1b\\");
      process.stdin.on("data", (data) => {
        if (data.toString() === "b") {
          report("state=idle:app=probe");
          report("state=blocked:id=worker:kind=question");
          report("state=done:id=finished");
        }
        if (data.toString() === "c") {
          report("state=idle:app=probe:msg=" + Buffer.from("New body").toString("base64"));
        }
        if (data.toString() === "x") {
          report("state=done:app=probe");
          report("state=blocked:id=worker");
          process.stdout.write("FINAL_TAIL\x1b]7501;state=working", () => process.exit(0));
        }
      });
      process.stdout.write("READY");
    `,
  );

  const shortcut = await agent.metadata.putShortcut({
    name: "Status",
    icon: "terminal",
    command: terminalCommand([process.execPath, program]),
  });

  const session = await agent.sessions.create(
    { workspaceId: workspace.id, shortcutId: shortcut.id },
    signal,
  );

  sessionId = session.id;
  const target = { workspaceId: workspace.id, sessionId };

  await expect
    .poll(async () => {
      const screen = await agent.sessions.snapshot(target);

      return screen.reason !== "ended" && screen.screen.some((line) => line.text === "READY");
    }, pollOptions)
    .toBe(true);

  await agent.sessions.send({ ...target, input: { type: "text", text: "b" } });

  await expect
    .poll(() => agent.sessions.list().sessions[0]?.programStatus, pollOptions)
    .toEqual({ states: ["done", "blocked", "idle"], records: 3 });

  expect(await agent.sessions.snapshot(target)).toMatchObject({
    programStatus: [
      { id: "", state: "idle", app: "probe" },
      { id: "worker", state: "blocked", kind: "question" },
      { id: "finished", state: "done" },
    ],
  });

  const changesBeforeBody = changed.length;

  await agent.sessions.send({ ...target, input: { type: "text", text: "c" } });

  await expect
    .poll(() => agent.sessions.snapshot(target), pollOptions)
    .toMatchObject({
      programStatus: expect.arrayContaining([
        { id: "", state: "idle", app: "probe", msg: "New body" },
      ]),
    });

  expect(changed).toHaveLength(changesBeforeBody);

  process.kill(agent.sessions.recorder.pid!, "SIGKILL");

  await expect
    .poll(() => agent.sessions.list().sessions[0]?.webStatus, pollOptions)
    .toBe("unavailable");

  expect(agent.sessions.list().sessions[0]?.programStatus).toEqual({
    states: ["done", "blocked", "idle"],
    records: 3,
  });

  agent.sessions.recover(target);

  await expect
    .poll(() => agent.sessions.list().sessions[0]?.webStatus, pollOptions)
    .toBe("available");

  expect(agent.sessions.list().sessions[0]?.programStatus).toEqual({ states: [], records: 0 });
  expect(await agent.sessions.snapshot(target)).toMatchObject({ programStatus: [] });
  await agent.sessions.send({ ...target, input: { type: "text", text: "b" } });

  await expect
    .poll(() => agent.sessions.list().sessions[0]?.programStatus, pollOptions)
    .toEqual({ states: ["done", "blocked", "idle"], records: 3 });

  for (const attachmentId of ["first", "second"]) {
    streams.set(attachmentId, { data: "", credit: 0, ready: false, ended: false });

    await agent.sessions.recorder.request({
      type: "attach",
      sessionId,
      attachmentId,
      history: "retained",
      historyGap: true,
    });
  }

  await expect
    .poll(() => [...streams.values()].every((stream) => stream.ready), pollOptions)
    .toBe(true);

  await agent.sessions.send({ ...target, input: { type: "text", text: "x" } });

  await expect
    .poll(() => [...streams.values()].every((stream) => stream.ended), pollOptions)
    .toBe(true);

  const finalOutput = "FINAL_TAIL\x1b]7501;state=working";

  for (const stream of streams.values()) {
    expect(stream.dataAtEnd).toBe(stream.data);
    expect(stream.dataAtEnd).toContain(finalOutput);
    // PowerShell restores its title and terminal modes after the program's final write.
    if (process.platform !== "win32") {
      expect(stream.dataAtEnd!.endsWith(finalOutput)).toBe(true);
    }
  }

  await expect.poll(() => agent.sessions.list().sessions, pollOptions).toEqual([]);
}, 15000);

test("oversized program records fail only the snapshot and remain readable after clearing", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });

  await once(server, "listening");

  cleanups.push(async () => {
    for (const peer of server.clients) {
      peer.terminate();
    }

    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const replies: Reply[] = [];

  const connected = new Promise<WebSocket>((resolve) => {
    server.once("connection", (peer) => {
      peer.on("message", (data) => {
        const message = JSON.parse(data.toString());

        if (message.type === "rpc.result") {
          replies.push(message.reply);
        }
      });

      resolve(peer);
    });
  });

  const { agent, workspace, dataDir, signal } = await fixture({
    server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  });

  await agent.start();
  const peer = await connected;
  const program = join(dataDir, "program-status-budget.mjs");

  await writeFile(
    program,
    String.raw`
      process.stdin.setRawMode(true);
      process.stdin.resume();
      const report = (body) => process.stdout.write("\x1b]7501;" + body + "\x1b\\");
      process.stdin.on("data", (data) => {
        if (data.toString() === "b") {
          const msg = Buffer.from("\\".repeat(2048)).toString("base64");
          const title = Buffer.from("\\".repeat(192)).toString("base64");
          for (let index = 0; index < 256; index++) {
            report("state=done:id=r" + index + ":msg=" + msg + ":title=" + title);
          }
        }
        if (data.toString() === "c") {
          report("state=clear");
          report("state=done:msg=" + Buffer.from("Small body").toString("base64"));
        }
      });
      process.stdout.write("READY");
    `,
  );

  const shortcut = await agent.metadata.putShortcut({
    name: "Status budget",
    icon: "terminal",
    command: terminalCommand([process.execPath, program]),
  });

  const session = await agent.sessions.create(
    { workspaceId: workspace.id, shortcutId: shortcut.id },
    signal,
  );

  const target = { workspaceId: workspace.id, sessionId: session.id };

  await expect
    .poll(() => agent.sessions.snapshot(target), pollOptions)
    .toMatchObject({
      screen: expect.arrayContaining([expect.objectContaining({ text: "READY" })]),
    });

  await agent.sessions.send({ ...target, input: { type: "text", text: "b" } });

  await expect
    .poll(() => agent.sessions.list().sessions[0]?.programStatus, pollOptions)
    .toEqual({ states: ["done"], records: 256 });

  peer.send(
    JSON.stringify({
      type: "rpc.request",
      id: "large",
      method: "sessions.snapshot",
      params: target,
    }),
  );

  await expect
    .poll(() => replies.find((reply) => reply.id === "large"), pollOptions)
    .toMatchObject({
      outcome: "failed",
      error: { code: "limit_exceeded" },
    });

  expect(agent.sessions.list().sessions[0]).toMatchObject({
    webStatus: "available",
    programStatus: { states: ["done"], records: 256 },
  });

  await agent.sessions.send({ ...target, input: { type: "text", text: "c" } });

  await expect
    .poll(() => agent.sessions.list().sessions[0]?.programStatus, pollOptions)
    .toEqual({ states: ["done"], records: 1 });

  peer.send(
    JSON.stringify({
      type: "rpc.request",
      id: "small",
      method: "sessions.snapshot",
      params: target,
    }),
  );

  await expect
    .poll(() => replies.find((reply) => reply.id === "small"), pollOptions)
    .toMatchObject({
      outcome: "succeeded",
      result: { programStatus: [{ id: "", state: "done", msg: "Small body" }] },
    });

  expect(agent.sessions.list().sessions[0]?.webStatus).toBe("available");
}, 15000);

// The unmanaged default-server fixture uses POSIX tmux command launching without a Windows job.
test.skipIf(process.platform === "win32")(
  "program queries default off and answer once before DA1 with two attached viewers",
  async () => {
    const ready = new Set<string>();

    const { agent, workspace, dataDir, signal } = await fixture({
      observers: {
        frame: (message) => {
          if (message.type === "frame" && message.frame.type === "ready") {
            ready.add(message.attachmentId);
          }
        },
      },
    });

    const program = join(dataDir, "program-status-query.mjs");

    await writeFile(
      program,
      String.raw`
      import { writeFileSync } from "node:fs";
      const path = process.argv[2];
      const results = [];
      let received;
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.on("data", (data) => {
        if (received !== undefined) {
          received += data.toString();
          return;
        }
        const command = data.toString();
        received = "";
        const query = "\x1b]7501;?\x1b\\";
        if (command === "s") {
          process.stdout.write(query.slice(0, 5));
          setTimeout(() => process.stdout.write(query.slice(5) + "\x1b[c"), 10);
        } else if (command === "b") {
          process.stdout.write("\x1b]7501;?\x07\x1b[c");
        } else if (command === "r") {
          process.stdout.write("\x1b]7501;state=working\x1b\\\x1b[c");
        } else {
          process.stdout.write(query + "\x1b[c");
        }
        setTimeout(() => {
          results.push(received);
          received = undefined;
          writeFileSync(path, JSON.stringify(results));
        }, 100);
      });
      writeFileSync(path + ".ready", "ready");
      process.stdout.write("READY");
    `,
    );

    const reply =
      "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\";

    const da1 = "\x1b[?1;2c";

    const defaultOutput = join(dataDir, "query-default.json");
    const defaultSocket = join(dataDir, "default.sock");

    await tmux(defaultSocket, [
      "-f",
      "/dev/null",
      "new-session",
      "-d",
      "-s",
      "query",
      shellWords([process.execPath, program, defaultOutput]),
    ]);

    cleanups.push(() => tmux(defaultSocket, ["kill-server"]));
    await expect.poll(() => readFile(defaultOutput + ".ready", "utf8"), pollOptions).toBe("ready");

    expect((await tmux(defaultSocket, ["show-options", "-gwv", "program-status"])).trim()).toBe(
      "off",
    );

    await tmux(defaultSocket, ["send-keys", "-t", "query", "q"]);

    await expect
      .poll(async () => JSON.parse(await readFile(defaultOutput, "utf8")), pollOptions)
      .toEqual([da1]);

    const output = join(dataDir, "query-private.json");

    const shortcut = await agent.metadata.putShortcut({
      name: "Status query",
      icon: "terminal",
      command: "exec " + shellWords([process.execPath, program, output]),
    });

    const session = await agent.sessions.create(
      { workspaceId: workspace.id, shortcutId: shortcut.id },
      signal,
    );

    const target = { workspaceId: workspace.id, sessionId: session.id };

    await expect.poll(() => readFile(output + ".ready", "utf8"), pollOptions).toBe("ready");
    const { socket } = await paneIdentity(dataDir, session.id);

    expect((await tmux(socket, ["show-options", "-gwv", "program-status"])).trim()).toBe("on");
    for (const attachmentId of ["query-first", "query-second"]) {
      await agent.sessions.recorder.request({
        type: "attach",
        sessionId: session.id,
        attachmentId,
        history: "retained",
        historyGap: false,
      });
    }

    await expect.poll(() => ready.size, pollOptions).toBe(2);
    const expected: string[] = [];

    for (const command of ["q", "b", "s", "r"]) {
      await agent.sessions.send({ ...target, input: { type: "text", text: command } });
      expected.push(command === "r" ? da1 : reply + da1);

      await expect
        .poll(async () => JSON.parse(await readFile(output, "utf8")), pollOptions)
        .toEqual(expected);
    }
  },
  15000,
);

function rejectCreation(
  recorder: Agent["sessions"]["recorder"],
  reject: (sessionId: string) => Promise<never>,
): Mock<Agent["sessions"]["recorder"]["create"]> | Mock<Agent["sessions"]["recorder"]["request"]> {
  const request = recorder.request.bind(recorder);
  const create = recorder.create.bind(recorder);

  return process.platform === "win32"
    ? vi.spyOn(recorder, "create").mockImplementation((message) => {
        const creation = create(message);

        return { ...creation, result: creation.result.then(() => reject(message.sessionId)) };
      })
    : vi.spyOn(recorder, "request").mockImplementation(async (message) => {
        const result = await request(message);

        if (message.type === "create") {
          return reject(message.sessionId);
        }

        return result;
      });
}

test.each([
  "tmux control client is missing the flow-control flag",
  "tmux configuration failed: %config-error invalid option",
])("a known startup rejection ends the newly created terminal: %s", async (diagnostic) => {
  const { agent, workspace, signal, dataDir } = await fixture();
  const recorder = agent.sessions.recorder;
  let identity: { socket: string; paneId: string } | undefined;
  let directory: string | undefined;
  let rejectedId: string | undefined;

  const rejectCreated = async (sessionId: string) => {
    rejectedId = sessionId;
    directory = join(dataDir, "run", sessionId);
    identity = await paneIdentity(dataDir, sessionId);

    expect((await tmux(identity.socket, ["display-message", "-p", "#{pane_dead}"])).trim()).toBe(
      "0",
    );

    throw new AppError(recorderStartupCheckFailed, diagnostic);
  };

  const interception = rejectCreation(recorder, rejectCreated);

  try {
    await expect(
      agent.sessions.create({ workspaceId: workspace.id }, signal),
    ).rejects.toMatchObject({ code: "unsupported", message: diagnostic });

    expect(identity).toBeDefined();
    expect(agent.sessions.list().sessions).toEqual([]);
    await expect(access(directory!)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(tmux(identity!.socket, ["list-panes"])).rejects.toThrow();

    expect(
      await agent.sessions.snapshot({ workspaceId: workspace.id, sessionId: rejectedId }),
    ).toMatchObject({
      reason: "ended",
      exitCode: null,
      explicit: false,
    });
  } finally {
    interception.mockRestore();
  }
});

test("a known rejection retains an uncertain recording cleanup result after ending the server", async () => {
  const { agent, workspace, dataDir, signal } = await fixture();
  let sessionId: string | undefined;

  const interception = rejectCreation(agent.sessions.recorder, async (id) => {
    sessionId = id;
    throw new OperationError(
      recorderStartupCheckFailed,
      "tmux configuration failed; recording cleanup failed",
      "unknown",
      { sessionId: id },
    );
  });

  try {
    const reply = await agent.sessions.create({ workspaceId: workspace.id }, signal).then(
      (result) => ({ outcome: "succeeded", result }),
      (error: unknown) => errorReply("create", error),
    );

    expect(reply).toMatchObject({
      outcome: "unknown",
      result: { sessionId },
      error: {
        code: "unsupported",
        message: "tmux configuration failed; recording cleanup failed",
      },
    });

    expect(agent.sessions.list().sessions).toEqual([]);

    await expect(access(join(dataDir, "run", sessionId!))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    interception.mockRestore();
  }
});

// Renaming the Unix socket makes the real kill fail while the original pane remains observable.
test.skipIf(process.platform === "win32")(
  "a rejected startup reports unknown and the session ID when its live pane cannot be cleaned up",
  async () => {
    const { agent, workspace, dataDir, signal } = await fixture();
    const actualTmux = terminalNode.tmux;
    const actualKill = terminalNode.killTerminalServer;
    let sessionId: string | undefined;
    let identity: { socket: string; paneId: string } | undefined;
    let before: string | undefined;

    const rejection = rejectCreation(agent.sessions.recorder, async (id) => {
      sessionId = id;
      identity = await paneIdentity(dataDir, id);

      before = await actualTmux(identity.socket, [
        "display-message",
        "-p",
        "#{pane_id} #{pane_pid} #{pane_dead}",
      ]);

      throw new AppError(recorderStartupCheckFailed, "tmux configuration failed");
    });

    const killFailure = vi
      .spyOn(terminalNode, "killTerminalServer")
      .mockImplementation(async (...args) => {
        if (args[0] !== identity?.socket) {
          return actualKill(...args);
        }

        await rename(identity.socket, identity.socket + ".held");
        try {
          return await actualKill(...args);
        } finally {
          await rename(identity.socket + ".held", identity.socket);
        }
      });

    try {
      const reply = await agent.sessions.create({ workspaceId: workspace.id }, signal).then(
        (result) => ({ outcome: "succeeded", result }),
        (error: unknown) => errorReply("create", error),
      );

      expect(reply).toMatchObject({
        outcome: "unknown",
        result: { sessionId },
        error: {
          code: "unsupported",
          message: expect.stringMatching(/^tmux configuration failed; terminal cleanup failed:/),
        },
      });

      expect(sessionId).toBeDefined();
      expect(agent.sessions.list().sessions.map((session) => session.id)).toEqual([sessionId]);

      expect(
        await actualTmux(identity!.socket, [
          "display-message",
          "-p",
          "#{pane_id} #{pane_pid} #{pane_dead}",
        ]),
      ).toBe(before);
    } finally {
      rejection.mockRestore();
      killFailure.mockRestore();
    }
  },
);
