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
import { deviceSessions } from "../src/devices/workspace-status";
import { BrowserConnection } from "../src/lib/browser-connection";
import type { TerminalTarget } from "../src/terminal/display";
import {
  TerminalScreens,
  type SessionAvailability,
  type TerminalScreenSnapshot,
} from "../src/terminal/screens";
import { createSession, type SessionCreation } from "../src/terminal/use-sessions";
import type { EndResultCheck } from "../src/terminal/end-result";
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

function openDisplay(connection: BrowserConnection): {
  screens: TerminalScreens;
  snapshot(): TerminalScreenSnapshot | undefined;
  reattach(availability?: SessionAvailability): void;
} {
  const snapshots: TerminalScreenSnapshot[] = [];

  const changed = (snapshot: TerminalScreenSnapshot): void => {
    snapshots.push(snapshot);
  };

  const screens: TerminalScreens = new TerminalScreens(document.createElement("div"), target, {
    changed,
    connection,
  });

  screens.context({ visible: true });

  return {
    screens,
    snapshot: () => snapshots.at(-1),
    reattach(availability?: SessionAvailability): void {
      screens.attach(document.createElement("div"), changed);
      screens.context({ visible: true, availability });
    },
  };
}

test("a link opened just before exit reads the final screen after the session leaves the list", async (): Promise<void> => {
  const requests: RpcRequest[] = [];

  await serveAttachment(
    missingReply,
    (request: RpcRequest, response: ServerResponse): void => {
      requests.push(request);
      succeed(response, request, savedExit);
    },
    async ({ connection, channels }: AttachmentFixture): Promise<void> => {
      const { screens, snapshot } = openDisplay(connection);

      try {
        screens.context({ visible: true, availability: "ended" });
        await vi.waitFor(() => expect(snapshot()?.endResult).toEqual(savedExit));
        expect(snapshot()?.inputAvailable).toBe(false);
        expect(channels).toHaveLength(1);

        expect(requests).toMatchObject([
          {
            method: "sessions.snapshot",
            params: {
              workspaceId: session.workspaceId,
              sessionId: session.id,
              attrs: true,
            },
          },
        ]);
      } finally {
        screens.dispose();
      }
    },
  );
});

test.each([missingReply, { status: 200, body: channel, socketError: missing }])(
  "a first attachment with %j keeps its only end result across a remount and list removal",
  async (reply: AttachmentReply): Promise<void> => {
    const requests: RpcRequest[] = [];
    const release = deferred<void>();

    await serveAttachment(
      reply,
      (request: RpcRequest, response: ServerResponse): void => {
        requests.push(request);
        void release.promise.then(() => succeed(response, request, ended));
      },
      async ({ connection, socket, channels }): Promise<void> => {
        const { screens, snapshot, reattach } = openDisplay(connection);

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
          screens.context({ visible: true, availability: "ended" });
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

test.each([
  { status: 200, body: channel },
  { status: 503, body: { error: { code: "offline", message: "Device disconnected" } } },
] satisfies AttachmentReply[])(
  "an interrupted first attachment (HTTP $status) checks the automatic retry once",
  async (reply: AttachmentReply): Promise<void> => {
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
        const { screens, snapshot } = openDisplay(connection);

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
  "a missing attachment retains $expected after snapshot HTTP $status across remount",
  async ({ status, body, expected }): Promise<void> => {
    const requests: RpcRequest[] = [];

    await serveAttachment(
      missingReply,
      (request: RpcRequest, response: ServerResponse): void => {
        requests.push(request);
        response.statusCode = status;
        response.end(JSON.stringify("outcome" in body ? { id: request.id, ...body } : body));
      },
      async ({ connection, channels }): Promise<void> => {
        const { screens, snapshot, reattach } = openDisplay(connection);

        try {
          await vi.waitFor(() => expect(snapshot()?.endResult).toMatchObject(expected));
          screens.detach();
          reattach();

          expect(snapshot()).toMatchObject({
            state: { status: "error", error: missing },
            endResult: expected,
            inputAvailable: false,
          });

          expect(channels).toHaveLength(1);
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
    sessions: [session],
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

test.each([
  busyReply,
  { status: 200, body: channel, socketError: busy },
] satisfies AttachmentReply[])(
  "a busy attachment (HTTP $status) sees the end before the creation receipt arrives",
  async (reply: AttachmentReply): Promise<void> => {
    const registered = deferred<void>();
    const release = deferred<void>();
    const requests: RpcRequest[] = [];

    await serveAttachment(
      reply,
      (request: RpcRequest, response: ServerResponse): void => {
        requests.push(request);
        if (request.method === "sessions.create") {
          registered.resolve();
          void release.promise.then(() => succeed(response, request, session));
        } else {
          succeed(response, request, savedExit);
        }
      },
      async ({ connection, channels, socket }): Promise<void> => {
        const creation: Promise<SessionCreation> = createSession(connection, target, "shortcut");

        await registered.promise;
        const { screens, snapshot } = openDisplay(connection);

        try {
          screens.context({ visible: true, availability: "available" });
          if (reply.socketError) {
            await vi.waitFor(() => expect(socket.onmessage).toBeTypeOf("function"));
            socket.receive(JSON.stringify({ type: "error", ...reply.socketError }));
          }

          await vi.waitFor(() => expect(snapshot()?.state.error).toMatchObject(busy));
          expect(snapshot()?.endResult).toBeUndefined();
          expect(requests).toMatchObject([{ method: "sessions.create" }]);
          screens.context({ visible: true, availability: "ended" });
          await vi.waitFor(() => expect(snapshot()?.endResult).toEqual(savedExit));
          release.resolve();
          await expect(creation).resolves.toEqual({ sessionId: session.id });
          expect(snapshot()?.endResult).toEqual(savedExit);
          expect(channels).toHaveLength(1);

          expect(requests).toMatchObject([
            { method: "sessions.create" },
            { method: "sessions.snapshot", params: { sessionId: session.id } },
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
  { first: "active", replyBeforeExit: true },
  { first: "active", replyBeforeExit: false },
  { first: "failed", replyBeforeExit: true },
  { first: "failed", replyBeforeExit: false },
] as const)(
  "an exit supersedes a $first lookup (reply before exit: $replyBeforeExit)",
  async ({
    first,
    replyBeforeExit,
  }: {
    first: "active" | "failed";
    replyBeforeExit: boolean;
  }): Promise<void> => {
    const release = deferred<void>();
    const requests: RpcRequest[] = [];

    await serveAttachment(
      busyReply,
      (request: RpcRequest, response: ServerResponse): void => {
        requests.push(request);
        if (requests.length === 1) {
          void release.promise.then((): void => {
            if (first === "failed") {
              response.end(JSON.stringify({ id: request.id, outcome: "failed", error: timeout }));
            } else {
              succeed(response, request, active);
            }
          });
        } else {
          succeed(response, request, savedExit);
        }
      },
      async ({ connection }): Promise<void> => {
        const { screens, snapshot } = openDisplay(connection);

        try {
          screens.context({ visible: true, availability: "missing" });
          await vi.waitFor(() => expect(requests).toHaveLength(1));
          if (replyBeforeExit) {
            release.resolve();
            await vi.waitFor(() => expect(snapshot()?.endResult?.reason).toBe(first));
          }

          screens.context({ visible: true, availability: "ended" });
          release.resolve();
          await vi.waitFor(() => expect(snapshot()?.endResult).toEqual(savedExit));

          expect(requests).toMatchObject([
            { method: "sessions.snapshot" },
            { method: "sessions.snapshot" },
          ]);
        } finally {
          release.resolve();
          screens.dispose();
        }
      },
    );
  },
);

test.each(["active", "failed"])(
  "retrying an %s lookup attaches to the original session before checking again",
  async (first: string): Promise<void> => {
    const requests: RpcRequest[] = [];
    const retry = deferred<ServerResponse>();

    await serveAttachment(
      { ...missingReply, handleRetry: retry.resolve },
      (request: RpcRequest, response: ServerResponse): void => {
        requests.push(request);
        if (requests.length > 1) {
          succeed(response, request, savedExit);
        } else if (first === "active") {
          succeed(response, request, active);
        } else {
          response.end(JSON.stringify({ id: request.id, outcome: "failed", error: timeout }));
        }
      },
      async ({ connection, channels }): Promise<void> => {
        const { screens, snapshot } = openDisplay(connection);

        try {
          await vi.waitFor(() => expect(snapshot()?.endResult?.reason).toBe(first));
          screens.restore("retained");
          const response: ServerResponse = await retry.promise;

          expect(requests).toHaveLength(1);
          response.statusCode = busyReply.status;
          response.end(JSON.stringify(busyReply.body));
          await vi.waitFor(() => expect(snapshot()?.endResult).toEqual(savedExit));
          expect(channels).toHaveLength(2);

          expect(requests).toMatchObject([
            { method: "sessions.snapshot", params: { sessionId: session.id } },
            { method: "sessions.snapshot", params: { sessionId: session.id } },
          ]);
        } finally {
          screens.dispose();
        }
      },
    );
  },
);

test("returning during a pending retry keeps the previous result available", async (): Promise<void> => {
  const retry = deferred<ServerResponse>();

  await serveAttachment(
    { ...missingReply, handleRetry: retry.resolve },
    (request: RpcRequest, response: ServerResponse): void => {
      response.end(JSON.stringify({ id: request.id, outcome: "failed", error: timeout }));
    },
    async ({ connection }: AttachmentFixture): Promise<void> => {
      const { screens, snapshot, reattach } = openDisplay(connection);

      try {
        await vi.waitFor(() => expect(snapshot()?.endResult?.reason).toBe("failed"));
        screens.restore("retained");
        await retry.promise;
        screens.detach();
        reattach();
        expect(snapshot()?.endResult?.reason).toBe("failed");
        expect(screens.connecting).toBe(false);
      } finally {
        screens.dispose();
      }
    },
  );
});

test.each(["ended", "missing"] as const)(
  "returning to the workspace honors a %s roster change that arrived during a cancelled retry",
  async (availability: "ended" | "missing"): Promise<void> => {
    const retry = deferred<ServerResponse>();
    const requests: RpcRequest[] = [];

    await serveAttachment(
      { ...missingReply, handleRetry: retry.resolve },
      (request: RpcRequest, response: ServerResponse): void => {
        requests.push(request);
        succeed(response, request, requests.length === 1 ? active : savedExit);
      },
      async ({ connection, channels }: AttachmentFixture): Promise<void> => {
        const { screens, snapshot, reattach } = openDisplay(connection);

        try {
          screens.context({ visible: true, availability: "available" });
          await vi.waitFor(() => expect(snapshot()?.endResult?.reason).toBe("active"));
          screens.restore("retained");
          await retry.promise;
          screens.context({ visible: true, availability });
          screens.detach();
          reattach(availability);

          await vi.waitFor(() => expect(snapshot()?.endResult).toEqual(savedExit));
          expect(channels).toHaveLength(2);

          expect(requests).toMatchObject([
            { method: "sessions.snapshot", params: { sessionId: session.id } },
            { method: "sessions.snapshot", params: { sessionId: session.id } },
          ]);
        } finally {
          screens.dispose();
        }
      },
    );
  },
);
