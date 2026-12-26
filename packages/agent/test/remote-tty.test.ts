import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, assert, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import {
  limits,
  type ChannelReady,
  type Session,
  type SnapshotResult,
} from "@kiteline/shared/protocol";
import { versionedPath } from "@kiteline/shared/protocol/client";
import { terminalOutputCost, type RecorderCall } from "@kiteline/shared/protocol/ipc";
import { tmux } from "@kiteline/shared/terminal/node";
import { client } from "../../cli/src/client.js";
import { rejectedUpgrade, serverFixture } from "../../server/test/fixture.js";
import { Agent } from "../src/agent.js";
import { TtyBridge } from "../src/terminal/tty.js";
import { testConfig } from "./support/config.js";
import { terminalOutstandingBytes } from "../../terminal-recorder/src/attachment.js";
import {
  terminalDirectory,
  removeTerminalDirectory,
  terminalShell,
  nodeCommand,
} from "../../terminal-recorder/test/support/terminal.js";

const cleanups: (() => Promise<unknown> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
}, 60000);

const polling = { timeout: 5000, interval: 20 };

async function fixture(): Promise<{
  agent: Agent;
  root: string;
  session: Session;
  params: { workspaceId: string; sessionId: string };
  api: ReturnType<typeof client>;
  identity: { server: string; deviceId: string; deviceToken: string };
  open: (
    mode: "tty" | "web",
    extra?: Record<string, unknown>,
  ) => Promise<{
    socket: WebSocket;
    frames: Record<string, unknown>[];
    order: string[];
    closed: Promise<unknown[]>;
    output: () => string;
    receivedCost: () => number;
    holdAcknowledgements: () => void;
    releaseAcknowledgements: () => void;
  }>;
  prepare: (mode: "tty" | "web", extra?: Record<string, unknown>) => Promise<ChannelReady>;
  connect: (
    mode: "tty" | "web",
    ready: ChannelReady,
  ) => Promise<{
    socket: WebSocket;
    frames: Record<string, unknown>[];
    order: string[];
    closed: Promise<unknown[]>;
    output: () => string;
    receivedCost: () => number;
    holdAcknowledgements: () => void;
    releaseAcknowledgements: () => void;
  }>;
  rejectedJoin: (ready: ChannelReady) => Promise<{ status: number | undefined; body: string }>;
  tmuxSocket: string;
}> {
  const server = await serverFixture();

  cleanups.push(server.close);
  const root = await terminalDirectory();

  cleanups.push(() => removeTerminalDirectory(root));
  await mkdir(join(root, "run"));
  const binding = server.store.newBinding();
  const identity = { ...server.store.bind(binding.code, "TTY test"), server: server.origin };
  const agent = new Agent(testConfig(root, { shell: terminalShell }), identity);

  cleanups.push(() => agent.close());
  const workspace = await agent.metadata.add(root);

  await agent.start();
  await expect.poll(() => server.app.connections.devices()[0]?.status, polling).toBe("online");

  const session = await agent.sessions.create(
    { workspaceId: workspace.id },
    new AbortController().signal,
  );

  const credential = server.store.createCredential("Attach", [identity.deviceId], null);
  const credentials = { server: server.origin, token: credential.token };
  const api = client(credentials);
  const params = { workspaceId: workspace.id, sessionId: session.id };
  const headers = { origin: server.origin, authorization: `Bearer ${credential.token}` };

  function channelUrl(ready: ChannelReady) {
    return (
      server.origin.replace("http:", "ws:") +
      versionedPath(`/api/channels/${ready.channelId}/terminal`)
    );
  }

  function prepare(mode: "tty" | "web", extra: Record<string, unknown> = {}) {
    return api.post<ChannelReady>(
      `/api/devices/${identity.deviceId}/channels`,
      {
        kind: "terminal.attach",
        params: { ...params, mode, cols: 80, rows: 24, term: "xterm-256color", ...extra },
      },
      undefined,
      "read-error",
    );
  }

  async function connect(mode: "tty" | "web", ready: ChannelReady) {
    const socket = new WebSocket(channelUrl(ready), { headers });

    cleanups.push(() => socket.terminate());
    let output = "";
    let consumed = 0;
    let acknowledge = true;
    const frames: Record<string, unknown>[] = [];
    const order: string[] = [];

    socket.on("message", (data, binary) => {
      const frame = binary ? undefined : (JSON.parse(data.toString()) as Record<string, unknown>);

      if (binary) {
        output += data.toString();
      } else {
        frames.push(frame!);
      }

      order.push(binary ? "bytes" : String(frame!.type));
      let credit = 0;

      if (mode === "tty") {
        if (binary) {
          credit = Buffer.byteLength(data as Buffer);
        }
      } else if (frame?.type !== "error" && frame?.type !== "input.error") {
        credit = terminalOutputCost(Buffer.byteLength(data as Buffer));
      }

      if (credit && socket.readyState === WebSocket.OPEN) {
        consumed += credit;
        if (acknowledge) {
          socket.send(JSON.stringify({ type: "consumed", bytes: consumed }));
        }
      }
    });

    const closed = once(socket, "close");

    await once(socket, "open");

    return {
      socket,
      frames,
      order,
      closed,
      output: () => output,
      receivedCost: () => consumed,
      holdAcknowledgements: () => {
        acknowledge = false;
      },
      releaseAcknowledgements: () => {
        acknowledge = true;
        socket.send(JSON.stringify({ type: "consumed", bytes: consumed }));
      },
    };
  }

  async function open(mode: "tty" | "web", extra: Record<string, unknown> = {}) {
    return connect(mode, await prepare(mode, extra));
  }

  return {
    agent,
    root,
    session,
    params,
    api,
    identity,
    open,
    prepare,
    connect,
    rejectedJoin: (ready: ChannelReady) => rejectedUpgrade(channelUrl(ready), headers),
    tmuxSocket: join(root, "run", session.id, "tmux.sock"),
  };
}

function holdTtyStart() {
  const start = TtyBridge.start;
  let release!: () => void;

  const delivery = new Promise<void>((resolve) => {
    release = resolve;
  });

  let created: TtyBridge | undefined;

  const held = vi.spyOn(TtyBridge, "start").mockImplementation(async (...args) => {
    const bridge = await start(...args);

    created = bridge;
    await delivery;

    return bridge;
  });

  return { created: () => created, release, restore: () => held.mockRestore() };
}

// The first Windows TTY bridge can take several seconds to start before tmux sees a client.
const firstTtyOutputTimeoutMs: number = process.platform === "win32" ? 15_000 : polling.timeout;
const sharedPaneTestTimeoutMs: number = process.platform === "win32" ? 30_000 : 15_000;

test(
  "TTY uses CLI credentials, shares the existing pane with Web, and detaches independently",
  async () => {
    const f = await fixture();
    const pane = () => tmux(f.tmuxSocket, ["display-message", "-p", "#{pane_pid} #{pane_dead}"]);
    const before = await pane();
    const web = await f.open("web", { mode: undefined });

    await expect.poll(() => web.frames.some((frame) => frame.type === "ready"), polling).toBe(true);
    web.socket.send(JSON.stringify({ type: "resize", cols: 0, rows: 24 }));

    await expect
      .poll(() => web.frames, polling)
      .toContainEqual(expect.objectContaining({ type: "input.error", code: "invalid_argument" }));

    expect(web.socket.readyState).toBe(WebSocket.OPEN);
    const beforeInput = await f.agent.sessions.snapshot(f.params);

    assert(beforeInput.reason === "full");
    const tty = await f.open("tty");

    tty.socket.send(
      Buffer.from(
        nodeCommand("require('node:fs').writeFileSync('shared.txt', process.argv[1] + '\\n')", [
          "中文",
        ]) + "\r",
      ),
    );

    await expect
      .poll(tty.output, { ...polling, timeout: firstTtyOutputTimeoutMs })
      .toContain("\x1b");

    await expect
      .poll(() => readFile(join(f.root, "shared.txt")), polling)
      .toEqual(Buffer.from("中文\n"));

    const afterInput = await f.agent.sessions.snapshot(f.params);

    assert(afterInput.reason === "full");
    expect(afterInput.input.inputSeq).toBeGreaterThan(beforeInput.input.inputSeq);

    await expect(
      f.agent.sessions.send({
        ...f.params,
        input: { type: "text", text: "stale" },
        ifInput: beforeInput.input,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    tty.socket.send(JSON.stringify({ type: "resize", cols: 93, rows: 31 }));

    await expect
      .poll(
        () => tmux(f.tmuxSocket, ["display-message", "-p", "#{pane_width}x#{pane_height}"]),
        polling,
      )
      .toBe("93x31\n");

    tty.socket.send(Buffer.from([2, 100]));
    await tty.closed;
    expect(tty.frames).toContainEqual({ type: "ended", exitCode: 0 });
    expect(await pane()).toBe(before);
    web.socket.send(Buffer.from(nodeCommand("process.stdout.write('AFTER-CLI\\n')") + "\r"));
    await expect.poll(web.output, polling).toContain("AFTER-CLI\r\n");
    const second = await f.open("tty");

    await expect.poll(second.output, polling).toContain("AFTER-CLI");
    second.socket.terminate();
    await second.closed;
    const cancelled = await f.open("tty");

    cancelled.socket.terminate();
    await cancelled.closed;

    await expect
      .poll(() => tmux(f.tmuxSocket, ["list-clients", "-F", "#{client_control_mode}"]), polling)
      .toBe("1\n");

    expect(await pane()).toBe(before);
  },
  sharedPaneTestTimeoutMs,
);

test("recorder failure closes an attached Web display while TTY keeps the same pane", async () => {
  const f = await fixture();

  const pane = () =>
    tmux(f.tmuxSocket, ["display-message", "-p", "#{pane_id} #{pane_pid} #{pane_dead}"]);

  const before = await pane();

  await expect(f.open("tty", { workspaceId: "other", rows: 0 })).rejects.toMatchObject({
    code: "not_found",
  });

  await expect(f.open("tty", { rows: 0 })).rejects.toMatchObject({ code: "invalid_argument" });
  const web = await f.open("web");

  await expect.poll(() => web.frames.some((frame) => frame.type === "ready"), polling).toBe(true);
  const reservedWeb = await f.prepare("web");
  const tty = await f.open("tty");

  await expect.poll(tty.output, polling).toContain("\x1b");
  process.kill(f.agent.sessions.recorder.pid!, "SIGKILL");

  await expect
    .poll(
      () => f.agent.sessions.list().sessions.find((item) => item.id === f.session.id)?.webStatus,
      polling,
    )
    .toBe("unavailable");

  await web.closed;

  expect(web.frames).toContainEqual(
    expect.objectContaining({ type: "error", code: "recording_unavailable" }),
  );

  expect(tty.socket.readyState).toBe(WebSocket.OPEN);

  tty.socket.send(
    Buffer.from(nodeCommand("require('node:fs').writeFileSync('retained.txt', 'retained')") + "\r"),
  );

  await expect
    .poll(() => readFile(join(f.root, "retained.txt"), "utf8").catch(() => ""), polling)
    .toBe("retained");

  expect(await pane()).toBe(before);
  expect(await f.api.cancelChannel(reservedWeb.channelId)).toEqual({ found: false });
  expect((await f.rejectedJoin(reservedWeb)).status).toBe(404);
  await expect(f.open("web")).rejects.toMatchObject({ code: "recording_unavailable" });

  await expect(f.open("web", { mode: "invalid" })).rejects.toMatchObject({
    code: "invalid_argument",
  });

  await expect(f.open("web", { history: "invalid" })).rejects.toMatchObject({
    code: "invalid_argument",
  });

  const second = await f.open("tty");

  await expect.poll(second.output, polling).toContain("\x1b");
  second.socket.send(JSON.stringify({ type: "consumed", bytes: Number.MAX_SAFE_INTEGER }));
  await second.closed;

  expect(second.frames).toContainEqual(
    expect.objectContaining({ type: "error", code: "invalid_argument" }),
  );

  tty.socket.send(Buffer.from([2, 100]));
  await tty.closed;
  expect(tty.frames).toContainEqual({ type: "ended", exitCode: 0 });
}, 15000);

test.each(["web", "tty"] as const)(
  "%s start rechecks a session removed after channel ready",
  async (mode) => {
    const f = await fixture();
    const ready = await f.prepare(mode);

    await f.agent.sessions.end({ workspaceId: f.params.workspaceId, sessionId: f.session.id });
    expect(f.agent.sessions.list().sessions).toEqual([]);
    const display = await f.connect(mode, ready);

    await display.closed;

    expect(display.frames).toContainEqual(
      expect.objectContaining({ type: "error", code: "not_found" }),
    );

    expect(display.frames.some((frame) => frame.type === "restore.begin")).toBe(false);
    expect(display.output()).toBe("");
  },
  15000,
);

test("cancelling a TTY before bridge delivery stops its client while the pane and Web continue", async () => {
  const f = await fixture();

  const pane = () =>
    tmux(f.tmuxSocket, ["display-message", "-p", "#{pane_id} #{pane_pid} #{pane_dead}"]);

  const before = await pane();
  const web = await f.open("web");

  await expect.poll(() => web.frames.some((frame) => frame.type === "ready"), polling).toBe(true);
  const held = holdTtyStart();

  try {
    const ready = await f.prepare("tty");
    const tty = await f.connect("tty", ready);

    await expect.poll(held.created, polling).toBeDefined();
    const clients = () => tmux(f.tmuxSocket, ["list-clients", "-F", "#{client_control_mode}"]);

    await expect.poll(async () => (await clients()).split("\n"), polling).toContain("0");
    tty.socket.terminate();
    await tty.closed;
    await f.api.cancelChannel(ready.channelId);
    // This RPC follows channel.cancel on the same control connection.
    await f.api.rpc(f.identity.deviceId, "sessions.list", { workspaceId: f.params.workspaceId });
    held.release();
    await expect.poll(clients, polling).toBe("1\n");
    expect(await pane()).toBe(before);
    web.socket.send(Buffer.from(nodeCommand("process.stdout.write('AFTER-CANCEL\\n')") + "\r"));
    await expect.poll(web.output, polling).toContain("AFTER-CANCEL\r\n");
  } finally {
    held.release();
    held.restore();
  }
}, 15000);

// This fixture treats MSYS client_pid as a host process PID when checking termination.
test.skipIf(process.platform === "win32")(
  "Agent shutdown waits for a withheld TTY bridge and its real cleanup",
  async () => {
    const f = await fixture();
    const held = holdTtyStart();

    try {
      const tty = await f.open("tty");

      await expect.poll(held.created, polling).toBeDefined();

      const clients = () =>
        tmux(f.tmuxSocket, ["list-clients", "-F", "#{?client_control_mode,,#{client_pid}}"]);

      await expect.poll(async () => (await clients()).trim(), polling).not.toBe("");
      const clientPid = Number((await clients()).trim());
      const bridge = held.created()!;
      const stop = bridge.stop.bind(bridge);
      let bridgeStopped = false;

      const stopped = vi.spyOn(bridge, "stop").mockImplementation(async () => {
        await stop();
        bridgeStopped = true;
      });

      let agentClosed = false;

      const closing = f.agent.close().then(() => {
        agentClosed = true;
      });

      void closing.catch(() => {});
      try {
        await tty.closed;
        await expect.poll(() => f.agent.sessions.list().sessions, polling).toEqual([]);
        expect(agentClosed).toBe(false);
        expect(bridgeStopped).toBe(false);
        held.release();
        await closing;
        expect(bridgeStopped).toBe(true);
        expect(() => process.kill(clientPid, 0)).toThrow(/ESRCH/);
      } finally {
        held.release();
        try {
          await closing;
        } finally {
          stopped.mockRestore();
        }
      }
    } finally {
      held.release();
      held.restore();
    }
  },
  15000,
);

test("ending blocks live RPCs while end observations wait and Web attaches to the existing pane", async () => {
  const f = await fixture();

  const before = await tmux(f.tmuxSocket, [
    "display-message",
    "-p",
    "#{pane_id} #{pane_pid} #{pane_dead}",
  ]);

  const recorder = f.agent.sessions.recorder;
  const original = recorder.request.bind(recorder);
  const originalEnd = recorder.endSession.bind(recorder);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let endRequested = false;
  const requests: RecorderCall[] = [];

  recorder.request = async <T>(message: RecorderCall): Promise<T> => {
    requests.push(message);

    return original<T>(message);
  };

  const endSpy = vi.spyOn(recorder, "endSession").mockImplementation(async (...args) => {
    if (args[0] === f.session.id) {
      endRequested = true;
      await gate;
    }

    return originalEnd(...args);
  });

  const ending = f.agent.sessions.end({
    workspaceId: f.params.workspaceId,
    sessionId: f.session.id,
  });

  void ending.catch(() => {});
  let observationsCompleted = 0;
  let observations: Promise<PromiseSettledResult<unknown>[]> | undefined;

  try {
    await expect.poll(() => endRequested, polling).toBe(true);
    const beforeRejected = requests.length;

    observations = Promise.allSettled(
      [
        f.agent.dispatch("sessions.snapshot", f.params, new AbortController().signal),
        f.agent.dispatch(
          "sessions.wait",
          { ...f.params, timeoutMs: 10000 },
          new AbortController().signal,
        ),
      ].map((reading) =>
        reading.finally(() => {
          observationsCompleted++;
        }),
      ),
    );

    for (const method of ["sessions.send", "sessions.resize"]) {
      await expect(
        f.agent.dispatch(
          method,
          { ...f.params, tail: -1, input: null, timeoutMs: 0, cols: 0, rows: 0 },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: "recording_unavailable" });
    }

    expect(requests).toHaveLength(beforeRejected);
    expect(observationsCompleted).toBe(0);
    const web = await f.open("web");

    await expect.poll(() => web.frames.some((frame) => frame.type === "ready"), polling).toBe(true);
    expect(observationsCompleted).toBe(0);
    expect(requests.filter(({ type }) => type === "snapshot" || type === "wait")).toEqual([]);

    expect(
      await tmux(f.tmuxSocket, ["display-message", "-p", "#{pane_id} #{pane_pid} #{pane_dead}"]),
    ).toBe(before);
  } finally {
    release();
    recorder.request = original;
    endSpy.mockRestore();
    await ending;
  }

  if (!observations) {
    throw new Error("Expected the pending terminal observations");
  }

  const results = await observations;

  expect(results[0]).toMatchObject({
    status: "fulfilled",
    value: { reason: "ended", explicit: true },
  });

  expect(results[1]).toEqual(results[0]);
  expect(f.agent.sessions.list().sessions).toEqual([]);
}, 15000);

const tailDeliveryTestTimeoutMs: number = 15_000;

async function checkWebTailAfterRemoval(action: "resume" | "stop recorder"): Promise<void> {
  const context: Awaited<ReturnType<typeof fixture>> = await fixture();
  const web: Awaited<ReturnType<typeof context.open>> = await context.open("web");

  await expect.poll(() => web.frames.some((frame) => frame.type === "ready"), polling).toBe(true);
  const tail = "\nTAIL-AFTER-REMOVAL\n";

  const body = Buffer.concat([
    Buffer.alloc(terminalOutstandingBytes + limits.dataChunkBytes, 120),
    Buffer.from(tail),
  ]);

  expect(body.length).toBeLessThan(limits.terminalDisplayBytes);
  await writeFile(join(context.root, "tail.bin"), body);
  web.holdAcknowledgements();
  const beforeCost = web.receivedCost();

  await tmux(context.tmuxSocket, [
    "send-keys",
    "-l",
    nodeCommand("process.stdout.write(require('node:fs').readFileSync('tail.bin'))") + "; exit 23",
  ]);

  await tmux(context.tmuxSocket, ["send-keys", "Enter"]);
  await expect.poll(() => context.agent.sessions.list().sessions, polling).toEqual([]);
  const heldCost = web.receivedCost() - beforeCost;

  expect(heldCost).toBeGreaterThan(terminalOutstandingBytes - limits.dataChunkBytes);
  expect(heldCost).toBeLessThanOrEqual(terminalOutstandingBytes);
  expect(web.socket.readyState).toBe(WebSocket.OPEN);
  expect(web.output()).not.toContain("TAIL-AFTER-REMOVAL");
  expect(web.frames.some((frame) => frame.type === "ended" || frame.type === "error")).toBe(false);

  if (action === "stop recorder") {
    const sessions: Agent["sessions"] = context.agent.sessions;
    const result: SnapshotResult = await sessions.snapshot(context.params);

    assert(result.reason === "ended");
    expect(result.exitCode).toBe(23);

    expect(result.snapshot?.screen).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining("TAIL-AFTER-REMOVAL") }),
    );

    const recorderPid: number | undefined = sessions.recorder.pid;

    assert(recorderPid !== undefined);
    process.kill(recorderPid, "SIGKILL");
    await expect.poll((): number => web.socket.readyState, polling).toBe(WebSocket.CLOSED);
    expect(web.frames.at(-1)).toMatchObject({ type: "error", code: "recording_unavailable" });
    expect(web.order.at(-1)).toBe("error");
    expect(await sessions.snapshot(context.params)).toEqual(result);

    return;
  }

  web.releaseAcknowledgements();
  await web.closed;
  expect(web.output().includes(body.toString().replaceAll("\n", "\r\n"))).toBe(true);
  expect(web.frames.at(-1)).toEqual({ type: "ended", exitCode: 23 });
  expect(web.order.at(-1)).toBe("ended");
}

test(
  "a channel drains its credit-blocked tail and ended after the session leaves the list",
  (): Promise<void> => checkWebTailAfterRemoval("resume"),
  tailDeliveryTestTimeoutMs,
);

test(
  "recorder exit closes a credit-blocked Web display after the session leaves the list",
  (): Promise<void> => checkWebTailAfterRemoval("stop recorder"),
  tailDeliveryTestTimeoutMs,
);

// This fixture suspends the POSIX tmux client with SIGSTOP to block native input.
test.skipIf(process.platform === "win32")(
  "blocked native input has a finite failure and cleanup without ending the pane",
  async () => {
    const f = await fixture();

    const bridge = await TtyBridge.start(
      f.tmuxSocket,
      { cols: 80, rows: 24, term: "xterm-256color" },
      () => {},
      () => {},
      () => {},
    );

    cleanups.push(() => bridge.stop());

    const clients = () =>
      tmux(f.tmuxSocket, ["list-clients", "-F", "#{?client_control_mode,,#{client_pid}}"]);

    await expect.poll(async () => (await clients()).trim(), polling).not.toBe("");
    const pid = Number((await clients()).trim());

    process.kill(pid, "SIGSTOP");
    const data = Buffer.alloc(64 * 1024, 120);

    expect(() => {
      for (let count = 0; count < 32; count++) {
        bridge.input(data);
      }
    }).toThrow("Terminal input backlog exceeds the limit");

    await bridge.stop();
    await expect.poll(async () => (await clients()).trim(), polling).toBe("");
    expect(() => process.kill(pid, 0)).toThrow();
    expect(await tmux(f.tmuxSocket, ["display-message", "-p", "#{pane_dead}"])).toBe("0\n");
  },
  15000,
);
