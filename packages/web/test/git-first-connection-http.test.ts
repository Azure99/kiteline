import { createRpcServer, routeFetchToServer, succeed, type RpcRequest } from "./support/rpc-http";
import { once } from "node:events";
import { type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { Duplex } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import { record, type Device, type Repo } from "@kiteline/shared/protocol";
import { WorkspaceGitState } from "../src/git/use-repos";
import { api } from "../src/lib/api";
import { BrowserConnection, type ConnectionSocket } from "../src/lib/browser-connection";
import { createReadControllerFixture } from "./support/read-controller";
import { deferred } from "./connection-transport";

// The WebSocket fixture uses the server workspace's existing transport dependency.
const { WebSocket, WebSocketServer }: typeof import("ws") = createRequire(
  new URL("../../server/package.json", import.meta.url),
)("ws");

interface PendingUpgrade {
  request: IncomingMessage;
  socket: Duplex;
  head: Buffer;
}

const workspaceId = "application";

const device: Device = {
  id: "development-device",
  name: "Development device",
  status: "online",
  lastSeenAt: null,
};

const repository: Repo = {
  id: "application",
  path: ".",
  rootPath: "/projects/application",
  gitDir: "/projects/application/.git",
  commonDir: "/projects/application/.git",
  linked: false,
  available: true,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

function connectionSocket(url: string): ConnectionSocket {
  const client = new WebSocket(url);

  const socket: ConnectionSocket = {
    get readyState(): number {
      return client.readyState;
    },
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    send: (data) => client.send(data),
    close: () => client.close(),
  };

  client.on("open", () => socket.onopen?.(new Event("open")));

  client.on("message", (data) =>
    socket.onmessage?.(new MessageEvent("message", { data: String(data) })),
  );

  client.on("error", () => socket.onerror?.(new Event("error")));

  client.on("close", (code, reason) => {
    socket.onclose?.(
      Object.assign(new Event("close"), {
        code,
        reason: String(reason),
        wasClean: code === 1000,
      }),
    );
  });

  return socket;
}

async function serveFirstConnection(
  options: { gitVisible?: boolean; rpc(request: RpcRequest, response: ServerResponse): void },
  run: (fixture: {
    workspace: WorkspaceGitState;
    connection: BrowserConnection;
    requests: RpcRequest[];
    openEvents(): Promise<void>;
  }) => Promise<void>,
): Promise<void> {
  const requests: RpcRequest[] = [];
  const events = new EventTarget();
  const upgradeReceived = deferred<void>();
  let upgrade: PendingUpgrade | undefined;
  const sockets = new Set<Duplex>();

  const server = createRpcServer(
    (request, response) => {
      requests.push(request);
      options.rpc(request, response);
    },
    (request, response) => {
      if (request.method !== "GET") {
        return false;
      }

      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ devices: [device] }));

      return true;
    },
  );

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  const websocketServer = new WebSocketServer({ noServer: true });

  websocketServer.on("connection", (socket) => {
    socket.on("message", (data) => {
      const message = record(JSON.parse(String(data)));

      if (message.type === "ping") {
        socket.send(JSON.stringify({ type: "pong" }));
      }
    });
  });

  server.on("upgrade", (request, socket, head) => {
    upgrade = { request, socket, head };
    upgradeReceived.resolve();
    events.dispatchEvent(new Event("upgrade"));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = routeFetchToServer(server);
  const eventsUrl = new URL("/api/events", origin);

  eventsUrl.protocol = "ws:";
  const page = createReadControllerFixture();
  const controller = page.controller;

  const workspace = new WorkspaceGitState(device.id, workspaceId, {
    controller,
    resourceFor: () => ({}),
  });

  const connection = new BrowserConnection({
    devices: (signal) => api("/api/devices", { signal }),
    socket: () => connectionSocket(eventsUrl.href),
    compatible: () => true,
    visible: () => true,
    message: () => {},
    opened: (detail) => {
      if (detail.initial) {
        page.firstConnection();
      } else {
        page.recover();
      }

      events.dispatchEvent(new CustomEvent("connected", { detail }));
    },
  });

  const stopConnection = connection.subscribe(() => {
    if (!connection.snapshot().devices) {
      return;
    }

    workspace.updateView({
      online: true,
      files: true,
      git: options.gitVisible === true,
    });
  });

  connection.start();
  try {
    await upgradeReceived.promise;

    await run({
      workspace,
      connection,
      requests,
      async openEvents(): Promise<void> {
        if (!upgrade) {
          await once(events, "upgrade");
        }

        if (!upgrade) {
          throw new Error("No pending events handshake");
        }

        const pending = upgrade;

        upgrade = undefined;
        const opened = once(events, "connected");

        websocketServer.handleUpgrade(pending.request, pending.socket, pending.head, (socket) => {
          websocketServer.emit("connection", socket, pending.request);
        });

        await opened;
      },
    });
  } finally {
    stopConnection();
    workspace.dispose();
    connection.dispose();
    for (const socket of websocketServer.clients) {
      socket.terminate();
    }

    for (const socket of sockets) {
      socket.destroy();
    }

    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });

    websocketServer.close();
  }
}

test("a cold file-tree discovery completes over HTTP before events open and is not scanned twice", async () => {
  await serveFirstConnection(
    {
      rpc: (request, response) =>
        succeed(response, request, { repos: [repository], issues: [], complete: true }),
    },
    async ({ workspace, connection, requests, openEvents }) => {
      await workspace.discovery.idle();
      expect(connection.snapshot().status).toBe("pending");
      expect(workspace.found(repository.id)).toBe(true);
      expect(requests).toHaveLength(1);
      await openEvents();
      await workspace.discovery.idle();
      expect(requests).toHaveLength(1);
      expect(workspace.found(repository.id)).toBe(true);
    },
  );
});

test("a quiet continuation failure after an issue page is refilled despite already valid partial discovery", async () => {
  let reads = 0;

  await serveFirstConnection(
    {
      rpc: (request, response) => {
        reads++;
        if (reads === 1) {
          succeed(response, request, {
            repos: [repository],
            issues: [
              { path: "private", error: { code: "permission_denied", message: "Access denied" } },
            ],
            complete: false,
            scanCursor: "remaining-repositories",
          });
        } else if (request.method === "cursors.release") {
          succeed(response, request, {});
        } else if (request.params.scanCursor) {
          response.destroy();
        } else {
          succeed(response, request, { repos: [repository], issues: [], complete: true });
        }
      },
    },
    async ({ workspace, requests, openEvents }) => {
      await workspace.discovery.idle();
      expect(workspace.discovery.snapshot().valid).toBe(true);
      expect(workspace.view().scan?.complete).toBe(false);
      expect(workspace.view().scan?.issues).toHaveLength(1);
      expect(workspace.view().error).toBeUndefined();
      await openEvents();
      await workspace.discovery.idle();
      const scans = requests.filter((request) => request.method === "repos.discover");

      expect(scans.map((request) => request.params.scanCursor)).toEqual([
        undefined,
        "remaining-repositories",
        undefined,
      ]);

      expect(workspace.view().scanComplete).toBe(true);
    },
  );
});

test("a discovery ending without a cursor retains its path issues on first connection", async () => {
  const issues = [
    { path: "private", error: { code: "permission_denied", message: "Cannot read the directory" } },
  ];

  await serveFirstConnection(
    {
      rpc: (request, response) =>
        succeed(response, request, { repos: [repository], issues, complete: false }),
    },
    async ({ workspace, requests, openEvents }) => {
      await workspace.discovery.idle();
      await openEvents();
      await workspace.discovery.idle();
      expect(requests).toHaveLength(1);
      expect(workspace.view().scan?.issues).toEqual(issues);
      expect(workspace.found(repository.id)).toBe(true);
    },
  );
});

test("a cold visible Git panel also performs one discovery round", async () => {
  await serveFirstConnection(
    {
      gitVisible: true,
      rpc: (request, response) =>
        succeed(response, request, { repos: [repository], issues: [], complete: true }),
    },
    async ({ workspace, requests, openEvents }) => {
      await workspace.discovery.idle();
      await openEvents();
      await workspace.discovery.idle();
      expect(requests).toHaveLength(1);
    },
  );
});

test("an issue page and its pending continuation complete across the first connection without a new round", async () => {
  const continuationReceived = deferred<void>();
  const completeContinuation = deferred<void>();

  await serveFirstConnection(
    {
      rpc: (request, response) => {
        if (!request.params.scanCursor) {
          succeed(response, request, {
            repos: [],
            complete: false,
            issues: [],
            scanCursor: "pending-continuation",
          });

          return;
        }

        continuationReceived.resolve();

        void completeContinuation.promise.then(() =>
          succeed(response, request, { repos: [repository], complete: true, issues: [] }),
        );
      },
    },
    async ({ workspace, requests, openEvents }) => {
      await continuationReceived.promise;
      await openEvents();

      expect(requests.map((request) => request.params.scanCursor)).toEqual([
        undefined,
        "pending-continuation",
      ]);

      completeContinuation.resolve();
      await workspace.discovery.idle();
      expect(requests).toHaveLength(2);
      expect(workspace.view().scanComplete).toBe(true);
    },
  );
});
