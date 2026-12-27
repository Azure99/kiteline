import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { afterEach, expect, test, vi } from "vitest";
import {
  defaultTerminalHistoryLines,
  type ChannelReady,
  type KitelineError,
  type Session,
  type SnapshotResult,
  type TerminalEndedResult,
  type TerminalMeta,
  type TerminalScreen,
} from "@kiteline/shared/protocol";
import { ApiError } from "../src/lib/api";
import { deviceSessions } from "../src/devices/workspace-status";
import { BrowserConnection } from "../src/lib/browser-connection";
import type { DisplayState, TerminalTarget } from "../src/terminal/display";
import { TerminalScreens, type TerminalScreenSnapshot } from "../src/terminal/screens";
import {
  CreatedSessionChecks,
  createSession,
  type SessionCreation,
  type CheckedSessionCreation,
  type EndResultCheck,
} from "../src/terminal/use-sessions";
import { deferred, FakeSocket } from "./connection-transport";
import { createRpcServer, serveHttp, serveRpc, succeed, type RpcRequest } from "./support/rpc-http";

vi.hoisted(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
});

afterEach((): void => {
  vi.unstubAllGlobals();
});

const session: Session = {
  id: "short-command",
  workspaceId: "project",
  name: "Print last line",
  createdAt: "2026-12-18T00:00:00Z",
  historyLines: defaultTerminalHistoryLines,
  state: "running",
  webStatus: "available",
};

const target: TerminalTarget = {
  deviceId: "device",
  workspaceId: session.workspaceId,
  sessionId: session.id,
};

function installDisplayHost(): FakeSocket {
  const socket: FakeSocket = new FakeSocket();

  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("location", new URL("http://localhost/"));

  vi.stubGlobal("document", {
    visibilityState: "visible",
    createElement: () =>
      Object.assign(new EventTarget(), {
        style: {},
        append(): void {},
        remove(): void {},
        replaceChildren(): void {},
      }),
  });

  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      disconnect(): void {}
    },
  );

  vi.stubGlobal("WebSocket", function (): FakeSocket {
    return socket;
  });

  return socket;
}

async function connectDevice(socket: FakeSocket): Promise<BrowserConnection> {
  const connection: BrowserConnection = new BrowserConnection({
    devices: async () => ({
      devices: [{ id: target.deviceId, name: "Device", status: "online", lastSeenAt: null }],
    }),
    socket: () => socket.transport,
    compatible: () => true,
    visible: () => true,
    message: () => {},
    opened: () => {},
  });

  connection.start();
  await Promise.resolve();
  socket.open();

  return connection;
}

const busy: KitelineError = { code: "busy", message: "Attachment refused" };
const missing: KitelineError = { code: "not_found", message: "Session is missing" };
const ended: TerminalEndedResult = { reason: "ended", exitCode: 17, explicit: false };

const channel: ChannelReady<TerminalMeta> = {
  channelId: "short-channel",
  meta: { terminalInputBytes: 256 * 1024 },
};

interface AttachmentReply {
  status: number;
  body: { error: KitelineError } | ChannelReady<TerminalMeta>;
  socketError?: KitelineError;
  handleRetry?(response: ServerResponse): void;
}

interface AttachmentFixture {
  socket: FakeSocket;
  eventSocket: FakeSocket;
  connection: BrowserConnection;
  channels: IncomingMessage[];
}

const busyReply: AttachmentReply = { status: 429, body: { error: busy } };
const missingReply: AttachmentReply = { status: 404, body: { error: missing } };

async function serveAttachment(
  reply: AttachmentReply,
  handleRpc: (request: RpcRequest, response: ServerResponse) => void,
  run: (fixture: AttachmentFixture) => Promise<void>,
): Promise<void> {
  const socket: FakeSocket = installDisplayHost();
  const channels: IncomingMessage[] = [];

  const server: Server = createRpcServer(
    handleRpc,
    (request: IncomingMessage, response: ServerResponse): boolean => {
      if (!request.url?.startsWith("/api/devices/device/channels")) {
        return false;
      }

      channels.push(request);
      if (channels.length > 1 && reply.handleRetry) {
        reply.handleRetry(response);

        return true;
      }

      response.statusCode = reply.status;
      response.end(JSON.stringify(reply.body));

      return true;
    },
  );

  await serveHttp(server, async (): Promise<void> => {
    const eventSocket: FakeSocket = new FakeSocket();
    const connection: BrowserConnection = await connectDevice(eventSocket);

    try {
      await run({ socket, eventSocket, connection, channels });
    } finally {
      connection.dispose();
    }
  });
}

function openDisplay(
  checks: CreatedSessionChecks,
  connection: BrowserConnection,
): {
  screens: TerminalScreens;
  snapshot(): TerminalScreenSnapshot | undefined;
  reattach(): void;
} {
  const snapshots: TerminalScreenSnapshot[] = [];

  const changed = (snapshot: TerminalScreenSnapshot): void => {
    snapshots.push(snapshot);
  };

  const screens: TerminalScreens = new TerminalScreens(document.createElement("div"), target, {
    changed,
    recordFirstAttachmentAndCheckEnd: checks.recordFirstAttachmentAndCheckEnd,
    connection,
  });

  screens.context({ visible: true });

  return {
    screens,
    snapshot: () => snapshots.at(-1),
    reattach(): void {
      screens.attach(document.createElement("div"), changed);
      screens.context({ visible: true });
    },
  };
}

test.each([
  busyReply,
  missingReply,
  { status: 200, body: channel, socketError: busy },
  { status: 200, body: channel, socketError: missing },
])(
  "a first attachment with %j keeps its only end result across a remount and list removal",
  async (reply: AttachmentReply): Promise<void> => {
    const checks: CreatedSessionChecks = new CreatedSessionChecks();
    const requests: RpcRequest[] = [];
    const release = deferred<void>();

    await serveAttachment(
      reply,
      (request: RpcRequest, response: ServerResponse): void => {
        requests.push(request);
        void release.promise.then(() => succeed(response, request, ended));
      },
      async ({ connection, socket, channels }): Promise<void> => {
        await checks.trackCreation(target, Promise.resolve({ session }));
        const { screens, snapshot, reattach } = openDisplay(checks, connection);

        try {
          if (reply.socketError) {
            await vi.waitFor(() => expect(socket.onmessage).toBeTypeOf("function"));
            socket.receive(JSON.stringify({ type: "error", ...reply.socketError }));
            socket.closed();
          }

          await vi.waitFor(() => expect(requests).toHaveLength(1));
          screens.detach();
          reattach();
          expect(snapshot()?.endResult?.reason).toBe("checking");
          screens.display?.sessionMissing();
          screens.context({ visible: false });
          expect(snapshot()?.endResult?.reason).toBe("checking");
          release.resolve();
          await vi.waitFor(() => expect(snapshot()?.endResult).toEqual(ended));
          screens.detach();
          reattach();

          expect(snapshot()).toMatchObject({
            inputAvailable: false,
            state: { status: "ended", exitCode: ended.exitCode },
            endResult: ended,
          });

          expect(channels).toHaveLength(1);

          expect(requests).toMatchObject([
            {
              method: "sessions.snapshot",
              params: { workspaceId: session.workspaceId, sessionId: session.id, attrs: true },
            },
          ]);
        } finally {
          release.resolve();
          screens.dispose();
        }
      },
    );
  },
);

const busyState: DisplayState = { status: "error", error: new ApiError(busy.code, busy.message) };

test.each([
  { status: 200, body: channel },
  { status: 503, body: { error: { code: "offline", message: "Device disconnected" } } },
] satisfies AttachmentReply[])(
  "an interrupted first attachment (HTTP $status) checks the automatic retry once",
  async (reply: AttachmentReply): Promise<void> => {
    const checks: CreatedSessionChecks = new CreatedSessionChecks();
    const requests: RpcRequest[] = [];

    function handleRetry(response: ServerResponse): void {
      response.statusCode = missingReply.status;
      response.end(JSON.stringify(missingReply.body));
    }

    await serveAttachment(
      { ...reply, handleRetry },
      (request: RpcRequest, response: ServerResponse): void => {
        requests.push(request);
        succeed(response, request, ended);
      },
      async ({ connection, eventSocket, socket, channels }: AttachmentFixture): Promise<void> => {
        await checks.trackCreation(target, Promise.resolve({ session }));
        const { screens, snapshot } = openDisplay(checks, connection);

        try {
          if ("channelId" in reply.body) {
            await vi.waitFor(() => expect(socket.onmessage).toBeTypeOf("function"));
            socket.closed();
          }

          await vi.waitFor(() => expect(snapshot()?.state.status).toBe("error"));
          expect(requests).toHaveLength(0);
          eventSocket.receive(JSON.stringify({ type: "pong" }));
          await vi.waitFor(() => expect(snapshot()?.endResult).toEqual(ended));
          expect(channels).toHaveLength(2);

          expect(requests).toMatchObject([
            {
              method: "sessions.snapshot",
              params: { sessionId: session.id, workspaceId: session.workspaceId, attrs: true },
            },
          ]);
        } finally {
          screens.dispose();
        }
      },
    );
  },
);

test.each([
  { status: "ready" },
  { status: "ended", exitCode: 0 },
  { status: "error", error: new ApiError("timeout", "Attachment timed out") },
  {
    status: "error",
    error: new ApiError("limit_exceeded", "Display transmission failed"),
  },
] satisfies DisplayState[])(
  "a first attachment with $status leaves no check for a later reconnect",
  async (state: DisplayState): Promise<void> => {
    const checks: CreatedSessionChecks = new CreatedSessionChecks();
    const read = vi.fn<() => Promise<void>>();

    await checks.trackCreation(target, Promise.resolve({ session }));
    checks.recordFirstAttachmentAndCheckEnd(session.id, state, read);
    checks.recordFirstAttachmentAndCheckEnd(session.id, busyState, read);
    expect(read).not.toHaveBeenCalled();
  },
);

test("a previous session or a display closed during startup has no pending check", async (): Promise<void> => {
  const checks: CreatedSessionChecks = new CreatedSessionChecks();
  const read = vi.fn<() => Promise<void>>();

  const missingState: DisplayState = {
    status: "error",
    error: new ApiError(missing.code, missing.message),
  };

  checks.recordFirstAttachmentAndCheckEnd(session.id, missingState, read);
  await checks.trackCreation(target, Promise.resolve({ session }));
  checks.forgetSession(session.id);
  checks.recordFirstAttachmentAndCheckEnd(session.id, missingState, read);
  expect(read).not.toHaveBeenCalled();
});

const lastOutput: TerminalScreen = {
  position: { epoch: "session", seq: 1 },
  input: { epoch: "session", inputSeq: 0 },
  cols: 80,
  rows: 1,
  active: "normal",
  cursor: { x: 0, y: 0, visible: false },
  synchronizedOutput: false,
  programStatus: [],
  screen: [{ text: "LAST", wrapped: false, attrs: [] }],
};

const active: SnapshotResult = { reason: "full", ...lastOutput };
const savedExit: TerminalEndedResult = { ...ended, snapshot: lastOutput };

const timeout: KitelineError = { code: "timeout", message: "Lookup failed" };
const noDevice: KitelineError = { code: "not_found", message: "Device not found" };

const unconfirmed: ApiError = new ApiError(
  "unsupported",
  "Startup check failed",
  "unknown",
  undefined,
  { sessionId: session.id },
);

test.each([
  { status: 200, body: { outcome: "succeeded", result: active }, expected: { reason: "active" } },
  { status: 200, body: { outcome: "failed", error: missing }, expected: { reason: "missing" } },
  {
    status: 200,
    body: { outcome: "failed", error: timeout },
    expected: { reason: "failed", error: { code: "timeout" } },
  },
  {
    status: 404,
    body: { error: noDevice },
    expected: { reason: "failed", error: { code: "not_found" } },
  },
] satisfies {
  status: number;
  body:
    | { outcome: "succeeded"; result: SnapshotResult }
    | { outcome: "failed"; error: KitelineError }
    | { error: KitelineError };
  expected: { reason: EndResultCheck["reason"]; error?: Pick<KitelineError, "code"> };
}[])(
  "a session confirmed by list retains $expected after snapshot HTTP $status until manual retry",
  async ({ status, body, expected }): Promise<void> => {
    const checks: CreatedSessionChecks = new CreatedSessionChecks();

    const requests: RpcRequest[] = [];

    await serveAttachment(
      busyReply,
      (request: RpcRequest, response: ServerResponse): void => {
        requests.push(request);
        response.statusCode = status;
        response.end(JSON.stringify("outcome" in body ? { id: request.id, ...body } : body));
      },
      async ({ connection, channels }): Promise<void> => {
        const creation: CheckedSessionCreation = await checks.trackCreation(
          target,
          Promise.resolve({ session, error: unconfirmed }),
        );

        expect(creation.endResultTarget).toBeUndefined();
        const { screens, snapshot, reattach } = openDisplay(checks, connection);

        try {
          await vi.waitFor(() => expect(snapshot()?.endResult).toMatchObject(expected));
          screens.detach();
          reattach();

          expect(snapshot()).toMatchObject({
            state: { status: "error", error: busy },
            endResult: expected,
            inputAvailable: false,
          });

          expect(channels).toHaveLength(1);
          screens.restore("retained");
          await vi.waitFor(() => expect(snapshot()?.state.error).toMatchObject(busy));
          expect(channels).toHaveLength(2);
          expect(snapshot()?.endResult).toBeUndefined();
          expect(requests).toHaveLength(1);
        } finally {
          screens.dispose();
        }
      },
    );
  },
);

test("an old roster in a write receipt stays stale while the device reconnects", async (): Promise<void> => {
  const socket = new FakeSocket();
  const connection = await connectDevice(socket);
  const { deviceId, workspaceId, sessionId } = target;
  const device = { id: deviceId, name: "Device", status: "online", lastSeenAt: null };

  const roster = {
    epoch: "server",
    revision: 2,
    sessions: [{ ...session, revision: 1 }],
    stale: true,
  };

  try {
    socket.receive(JSON.stringify({ type: "devices.changed", devices: [{ ...device, roster }] }));

    await serveRpc(
      (request, response) => {
        response.end(
          JSON.stringify({
            id: request.id,
            outcome: "unknown",
            error: { code: "offline", message: "Lost the connection" },
            roster,
          }),
        );
      },
      async () => {
        await expect(
          connection.sessionRpc(deviceId, "sessions.end", { workspaceId, sessionId }),
        ).rejects.toMatchObject({ code: "offline" });
      },
    );

    expect(deviceSessions(connection.snapshot())[deviceId]).toMatchObject({
      sessions: [session],
      usableAsCurrent: false,
    });
  } finally {
    connection.dispose();
  }
});

test.each([busyReply, missingReply])(
  "a starting session opened before creation succeeds checks the first HTTP $status attachment",
  async (reply: AttachmentReply): Promise<void> => {
    const checks: CreatedSessionChecks = new CreatedSessionChecks();
    const registered = deferred<void>();
    const release = deferred<void>();
    const starting: Session = { ...session, state: "starting", webStatus: "unavailable" };
    const snapshots: RpcRequest[] = [];

    await serveAttachment(
      reply,
      (request: RpcRequest, response: ServerResponse): void => {
        if (request.method === "sessions.create") {
          registered.resolve();
          void release.promise.then(() => succeed(response, request, session));
        } else {
          snapshots.push(request);
          succeed(response, request, ended);
        }
      },
      async ({ connection, channels, eventSocket }): Promise<void> => {
        const creation: Promise<CheckedSessionCreation> = checks.trackCreation(
          target,
          createSession(connection, target, "shortcut"),
        );

        await registered.promise;
        const device = { id: target.deviceId, name: "Device", status: "online", lastSeenAt: null };
        const roster = { epoch: "server", revision: 1, sessions: [{ ...starting, revision: 1 }] };

        eventSocket.receive(
          JSON.stringify({ type: "devices.changed", devices: [{ ...device, roster }] }),
        );

        expect(connection.snapshot().rosters?.[target.deviceId]?.sessions).toMatchObject([
          starting,
        ]);

        const { screens, snapshot, reattach } = openDisplay(checks, connection);

        try {
          await vi.waitFor(() => expect(snapshot()?.state).toMatchObject({ status: "error" }));
          expect(snapshots).toHaveLength(0);

          eventSocket.receive(
            JSON.stringify({
              type: "sessions.changed",
              deviceId: target.deviceId,
              workspaceId: target.workspaceId,
              sessionId: starting.id,
              info: null,
              revision: 2,
            }),
          );

          screens.display?.sessionMissing();
          screens.detach();
          release.resolve();
          await creation;
          expect(connection.snapshot().rosters?.[target.deviceId]?.sessions).toEqual([]);
          reattach();
          await vi.waitFor(() => expect(snapshot()?.endResult).toEqual(ended));
          expect(channels).toHaveLength(1);

          expect(snapshots).toMatchObject([
            {
              method: "sessions.snapshot",
              params: { workspaceId: session.workspaceId, sessionId: session.id, attrs: true },
            },
          ]);
        } finally {
          release.resolve();
          screens.dispose();
        }
      },
    );
  },
);

test.each([
  { beforeExit: active, afterExit: undefined },
  { beforeExit: undefined, afterExit: savedExit },
])(
  "a retry ending before ready shows the exit with a snapshot before or after it ($#)",
  async ({ beforeExit, afterExit }): Promise<void> => {
    const checks = new CreatedSessionChecks();
    const reply = deferred<SessionCreation>();
    const creation: Promise<CheckedSessionCreation> = checks.trackCreation(target, reply.promise);
    const retry = deferred<ServerResponse>();
    const lookup = deferred<(result: SnapshotResult) => void>();

    await serveAttachment(
      { ...busyReply, handleRetry: retry.resolve },
      (request, response) => lookup.resolve((result) => succeed(response, request, result)),
      async ({ connection, socket }): Promise<void> => {
        const { screens, snapshot, reattach } = openDisplay(checks, connection);

        try {
          await vi.waitFor(() => expect(snapshot()?.state.error).toMatchObject(busy));
          screens.restore("screen");
          const response: ServerResponse = await retry.promise;

          reply.resolve({ session });
          await creation;
          const sendSnapshot: (result: SnapshotResult) => void = await lookup.promise;

          if (beforeExit) {
            sendSnapshot(beforeExit);
            await vi.waitFor(() => expect(snapshot()?.endResult?.reason).toBe("active"));
          }

          response.end(JSON.stringify(channel));
          await vi.waitFor(() => expect(socket.onmessage).toBeTypeOf("function"));
          socket.receive(JSON.stringify({ type: "ended", exitCode: ended.exitCode }));
          socket.closed();
          await vi.waitFor(() => expect(snapshot()?.state.status).toBe("ended"));
          expect(snapshot()?.endResult).toBeUndefined();

          if (afterExit) {
            sendSnapshot(afterExit);
            await vi.waitFor(() => expect(snapshot()?.endResult).toEqual(afterExit));
          }

          screens.detach();
          reattach();
          expect(snapshot()?.state).toMatchObject({ status: "ended", exitCode: ended.exitCode });
          expect(snapshot()?.endResult).toEqual(afterExit);
        } finally {
          screens.dispose();
        }
      },
    );
  },
);

test("a confirmed end cancels the in-flight retry and survives list removal and remount", async (): Promise<void> => {
  const checks = new CreatedSessionChecks();
  const reply = deferred<SessionCreation>();
  const creation: Promise<CheckedSessionCreation> = checks.trackCreation(target, reply.promise);
  const retry = deferred<ServerResponse>();
  const requests: RpcRequest[] = [];

  await serveAttachment(
    { ...busyReply, handleRetry: retry.resolve },
    (request, response) => {
      requests.push(request);
      succeed(response, request, ended);
    },
    async ({ connection, channels }): Promise<void> => {
      const { screens, snapshot, reattach } = openDisplay(checks, connection);

      try {
        await vi.waitFor(() => expect(snapshot()?.state.error).toMatchObject(busy));
        screens.restore("retained");
        const response = await retry.promise;

        reply.resolve({ session });
        await creation;
        await vi.waitFor(() => expect(snapshot()?.endResult).toEqual(ended));
        await vi.waitFor(() => expect(response.closed).toBe(true));
        screens.display?.sessionMissing();
        screens.detach();
        reattach();

        expect(snapshot()).toMatchObject({
          state: { status: "ended", exitCode: ended.exitCode },
          endResult: ended,
          inputAvailable: false,
        });

        expect(channels).toHaveLength(2);
        expect(requests).toMatchObject([{ method: "sessions.snapshot" }]);
      } finally {
        screens.dispose();
      }
    },
  );
});

test("an early failed attachment owns the single check when confirmation finds no live session", async (): Promise<void> => {
  const checks: CreatedSessionChecks = new CreatedSessionChecks();
  const reply = deferred<SessionCreation>();
  const creation: Promise<CheckedSessionCreation> = checks.trackCreation(target, reply.promise);
  const read = vi.fn(async (): Promise<void> => {});

  checks.recordFirstAttachmentAndCheckEnd(session.id, busyState, read);
  reply.resolve({ error: unconfirmed });

  const result: CheckedSessionCreation = await creation;

  expect(result.error).toBe(unconfirmed);
  expect(result.endResultTarget).toBeUndefined();
  expect(read).toHaveBeenCalledOnce();
});

test("disposing a display during its only check ignores the late reply", async (): Promise<void> => {
  const checks: CreatedSessionChecks = new CreatedSessionChecks();
  const requests: RpcRequest[] = [];
  const release = deferred<void>();
  const changed = vi.fn<(snapshot: TerminalScreenSnapshot) => void>();
  let check: Promise<void> | undefined;

  await serveAttachment(
    busyReply,
    (request: RpcRequest, response: ServerResponse): void => {
      requests.push(request);
      void release.promise.then(() => succeed(response, request, ended));
    },
    async ({ connection }): Promise<void> => {
      await checks.trackCreation(target, Promise.resolve({ session }));

      const screens = new TerminalScreens(document.createElement("div"), target, {
        connection,
        changed,
        recordFirstAttachmentAndCheckEnd: (id, state, read) => {
          checks.recordFirstAttachmentAndCheckEnd(id, state, () => {
            check = read();

            return check;
          });
        },
      });

      screens.context({ visible: true });
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      checks.forgetSession(session.id);
      screens.dispose();
      changed.mockClear();
      release.resolve();
      await check;
      expect(changed).not.toHaveBeenCalled();
      expect(screens.display).toBeUndefined();
      expect(requests).toHaveLength(1);
    },
  );
});

test("a busy reconnect before the create reply cannot replace the first successful attachment", async (): Promise<void> => {
  const checks: CreatedSessionChecks = new CreatedSessionChecks();
  const reply = deferred<SessionCreation>();
  const creation: Promise<CheckedSessionCreation> = checks.trackCreation(target, reply.promise);
  const read = vi.fn<() => Promise<void>>();

  checks.recordFirstAttachmentAndCheckEnd("other", busyState, read);
  checks.recordFirstAttachmentAndCheckEnd(session.id, { status: "ready" }, read);
  checks.recordFirstAttachmentAndCheckEnd(session.id, busyState, read);
  reply.resolve({ session });
  await creation;
  checks.recordFirstAttachmentAndCheckEnd(session.id, busyState, read);
  expect(read).not.toHaveBeenCalled();
});

test("closing an early display while creation is pending discards the attachment", async (): Promise<void> => {
  const checks: CreatedSessionChecks = new CreatedSessionChecks();
  const reply = deferred<SessionCreation>();
  const creation: Promise<CheckedSessionCreation> = checks.trackCreation(target, reply.promise);
  const read = vi.fn<() => Promise<void>>();

  checks.recordFirstAttachmentAndCheckEnd(session.id, busyState, read);
  checks.forgetSession(session.id);
  reply.resolve({ session });
  await creation;
  checks.recordFirstAttachmentAndCheckEnd(session.id, busyState, read);
  expect(read).not.toHaveBeenCalled();
});
