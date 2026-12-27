import { afterEach, expect, test, vi } from "vitest";
import type { ServerResponse } from "node:http";
import type {
  Device,
  KitelineError,
  Session,
  TerminalEndedResult,
} from "@kiteline/shared/protocol";
import { BrowserConnection } from "../src/lib/browser-connection";
import { FakeSocket, deferred } from "./connection-transport";
import { deviceSessions, type DeviceSessions } from "../src/devices/workspace-status";
import {
  createSession,
  readEndResult,
  CreatedSessionChecks,
  type CheckedSessionCreation,
  type SessionCreation,
} from "../src/terminal/use-sessions";
import { serveRpc, succeed, type RpcRequest } from "./support/rpc-http";

const workspaceId = "workspace";

const original: Session = {
  id: "original",
  workspaceId,
  name: "Original terminal",
  createdAt: "2026-12-16T00:00:00Z",
  historyLines: 5000,
  state: "running",
  webStatus: "available",
};

const deviceId = "device";
const created: Session = { ...original, id: "created", name: "Created terminal" };
const socket = new FakeSocket();
const device: Device = { id: deviceId, name: "Host", status: "online", lastSeenAt: null };

const connection = new BrowserConnection({
  devices: async () => ({ devices: [device] }),
  socket: () => socket.transport,
  visible: () => true,
  compatible: () => true,
  message() {},
  opened() {},
});

afterEach(() => {
  connection.dispose();
  vi.unstubAllGlobals();
});

test("a missing baseline keeps the previous list stale until the current device confirms an empty roster", async () => {
  connection.start();
  await Promise.resolve();
  socket.open();
  const current = (): DeviceSessions => deviceSessions(connection.snapshot())[deviceId]!;

  const receive = (devices: Device[]): void =>
    socket.receive(JSON.stringify({ type: "devices.changed", devices }));

  expect(current()).toMatchObject({ loaded: false, valid: false });

  receive([
    {
      ...device,
      roster: { epoch: "one", revision: 1, sessions: [{ ...original, revision: 1 }] },
    },
  ]);

  expect(current()).toMatchObject({ valid: true, usableAsCurrent: true });
  receive([{ ...device, status: "offline", roster: { epoch: "one", revision: 2 } }]);

  expect(current()).toMatchObject({
    valid: false,
    usableAsCurrent: false,
    sessions: [{ id: original.id }],
  });

  receive([{ ...device, roster: { epoch: "one", revision: 3 } }]);

  expect(current()).toMatchObject({
    valid: false,
    usableAsCurrent: false,
    sessions: [{ id: original.id }],
  });

  receive([{ ...device, roster: { epoch: "one", revision: 4, sessions: [] } }]);
  expect(current()).toMatchObject({ valid: true, usableAsCurrent: true, sessions: [] });
});

test("a late create receipt cannot put a removed terminal back after an event", async () => {
  const observed = deferred<void>();
  const release = deferred<void>();
  const epoch = "online";
  const roster = { epoch, revision: 0, sessions: [] };

  connection.start();
  await Promise.resolve();
  socket.open();
  socket.receive(JSON.stringify({ type: "devices.changed", devices: [{ ...device, roster }] }));

  await serveRpc(
    (request, response) => {
      observed.resolve();

      void release.promise.then(() =>
        response.end(
          JSON.stringify({
            id: request.id,
            outcome: "succeeded",
            result: created,
            roster: { epoch, revision: 1, sessions: [{ ...created, revision: 1 }] },
          }),
        ),
      );
    },
    async () => {
      const creation = createSession(connection, { deviceId, workspaceId });

      await observed.promise;
      const change = { type: "sessions.changed", deviceId, workspaceId, sessionId: created.id };
      const info = { name: created.name, state: created.state, webStatus: created.webStatus };

      const sessions = (): DeviceSessions["sessions"] =>
        deviceSessions(connection.snapshot())[deviceId]!.sessions;

      socket.receive(JSON.stringify({ ...change, revision: 1, info }));
      expect(sessions()).toMatchObject([{ id: created.id }]);
      socket.receive(JSON.stringify({ ...change, revision: 2, info: null }));
      release.resolve();
      expect(await creation).toEqual({ session: created });
      expect(sessions()).toEqual([]);
    },
  );
});

test("a manual check can overtake a device replacement and its queued events", async () => {
  connection.start();
  await Promise.resolve();
  socket.open();
  const epoch = "server";
  const current = (): DeviceSessions => deviceSessions(connection.snapshot())[deviceId]!;

  function receive(device: Device): void {
    socket.receive(JSON.stringify({ type: "devices.changed", devices: [device] }));
  }

  const old = { epoch, revision: 1, sessions: [{ ...original, revision: 1 }] };
  const replacement = { epoch, revision: 5, sessions: [{ ...created, revision: 4 }] };

  receive({ ...device, roster: old });

  await serveRpc(
    (request, response) => {
      response.end(
        JSON.stringify({
          id: request.id,
          outcome: "succeeded",
          result: { sessions: [created], ended: [] },
          roster: replacement,
        }),
      );
    },
    async () => {
      await connection.sessionRpc(deviceId, "sessions.list", {});
      expect(current().sessions).toMatchObject([{ id: created.id }]);

      receive({ ...device, status: "offline", roster: { epoch, revision: 2 } });
      expect(current().usableAsCurrent).toBe(false);
      receive({ ...device, roster: { epoch, revision: 3 } });
      expect(current().sessions).toMatchObject([{ id: created.id }]);
      receive({ ...device, roster: replacement });
      expect(current()).toMatchObject({ usableAsCurrent: true, sessions: [{ id: created.id }] });
    },
  );
});

test("an HTTP check after a server restart retires the stale event stream", async () => {
  connection.start();
  await Promise.resolve();
  socket.open();

  const previous = {
    epoch: "previous server",
    revision: 8,
    sessions: [{ ...original, revision: 7 }],
  };

  const stale = JSON.stringify({
    type: "devices.changed",
    devices: [{ ...device, roster: previous }],
  });

  socket.receive(stale);

  await serveRpc(
    (request, response) => {
      response.end(
        JSON.stringify({
          id: request.id,
          outcome: "succeeded",
          result: { sessions: [created], ended: [] },
          roster: { epoch: "new server", revision: 2, sessions: [{ ...created, revision: 1 }] },
        }),
      );
    },
    async () => {
      await connection.sessionRpc(deviceId, "sessions.list", {});
      socket.receive(stale);

      expect(deviceSessions(connection.snapshot())[deviceId]).toMatchObject({
        valid: true,
        usableAsCurrent: false,
        sessions: [{ id: created.id }],
      });
    },
  );
});

test("an unconfirmed startup keeps the rejection and ID after an empty list check", async (): Promise<void> => {
  const requests: RpcRequest[] = [];

  await serveRpc(
    (request: RpcRequest, response: ServerResponse): void => {
      requests.push(request);

      if (request.method === "sessions.create") {
        response.end(
          JSON.stringify({
            id: request.id,
            outcome: "unknown",
            error: { code: "unsupported", message: "tmux configuration failed" },
            result: { sessionId: created.id },
          }),
        );
      } else {
        succeed(response, request, { sessions: [] });
      }
    },
    async (): Promise<void> => {
      const result: SessionCreation = await createSession(connection, { deviceId, workspaceId });

      expect(result.error).toMatchObject({
        code: "unsupported",
        message: "tmux configuration failed",
        outcome: "unknown",
        result: { sessionId: created.id },
      });

      expect(result.session).toBeUndefined();

      expect(requests).toMatchObject([
        { method: "sessions.create", params: { workspaceId } },
        { method: "sessions.list", params: {} },
      ]);
    },
  );
});

test.each([
  { code: "unsupported", message: "Startup check failed" },
  { code: "timeout", message: "Creation could not be confirmed" },
] satisfies KitelineError[])(
  "an unconfirmed shortcut with $code and no live session reads its end result by ID",
  async (error: KitelineError): Promise<void> => {
    const checks: CreatedSessionChecks = new CreatedSessionChecks();
    const requests: RpcRequest[] = [];
    const shortcutId: string = "print-last";
    const ended: TerminalEndedResult = { reason: "ended", exitCode: 17, explicit: false };

    await serveRpc(
      (request: RpcRequest, response: ServerResponse): void => {
        requests.push(request);
        if (request.method === "sessions.create") {
          response.end(
            JSON.stringify({
              id: request.id,
              outcome: "unknown",
              error,
              result: { sessionId: created.id },
            }),
          );
        } else if (request.method === "sessions.list") {
          succeed(response, request, { sessions: [original] });
        } else {
          succeed(response, request, ended);
        }
      },
      async (): Promise<void> => {
        const creation: CheckedSessionCreation = await checks.trackCreation(
          { deviceId, workspaceId },
          createSession(connection, { deviceId, workspaceId }, shortcutId),
        );

        if (!creation.endResultTarget) {
          throw new Error("No lookup target for the unconfirmed creation");
        }

        await expect(readEndResult(creation.endResultTarget)).resolves.toEqual(ended);
        expect(creation.error).toMatchObject({ ...error, outcome: "unknown" });
        expect(creation.session).toBeUndefined();

        expect(requests).toMatchObject([
          { method: "sessions.create", params: { workspaceId, shortcutId } },
          { method: "sessions.list", params: {} },
          {
            method: "sessions.snapshot",
            params: { workspaceId, sessionId: created.id, attrs: true },
          },
        ]);
      },
    );
  },
);

test.each([
  {
    outcome: "failed",
    error: { code: "recording_unavailable", message: "Recorder did not start" },
  },
  { outcome: "failed", error: { code: "timeout", message: "Request expired before startup" } },
  { outcome: "unknown", error: { code: "timeout", message: "No session ID was received" } },
] satisfies { outcome: "failed" | "unknown"; error: KitelineError }[])(
  "creation with $outcome/$error.code and no ID does not trigger verification",
  async ({ outcome, error }): Promise<void> => {
    const checks: CreatedSessionChecks = new CreatedSessionChecks();
    const methods: string[] = [];

    await serveRpc(
      (request: RpcRequest, response: ServerResponse): void => {
        methods.push(request.method);
        response.end(JSON.stringify({ id: request.id, outcome, error }));
      },
      async (): Promise<void> => {
        const creation: CheckedSessionCreation = await checks.trackCreation(
          { deviceId, workspaceId },
          createSession(connection, { deviceId, workspaceId }),
        );

        expect(creation.error).toMatchObject({ ...error, outcome });
        expect(creation.endResultTarget).toBeUndefined();
        expect(methods).toEqual(["sessions.create"]);
      },
    );
  },
);

test("the roster follows ending, offline retention, reconnection and eviction of the last screen", async () => {
  connection.start();
  await Promise.resolve();
  socket.open();

  const ended = {
    id: original.id,
    workspaceId,
    name: original.name,
    exitCode: 2,
    explicit: false,
    endedAt: Date.now(),
  };

  const current = (): DeviceSessions => deviceSessions(connection.snapshot())[deviceId]!;

  const changed = {
    type: "sessions.changed",
    deviceId,
    workspaceId,
    sessionId: original.id,
    info: null,
  };

  const roster = { epoch: "recorder", revision: 1, sessions: [{ ...original, revision: 1 }] };

  socket.receive(JSON.stringify({ type: "devices.changed", devices: [{ ...device, roster }] }));
  socket.receive(JSON.stringify({ ...changed, revision: 2, ended }));
  expect(current()).toMatchObject({ sessions: [], ended: [ended], valid: true });

  const lastSeen = { ...roster, sessions: [], revision: 2, ended: [ended] };

  const pendingNotice = {
    state: "notice",
    title: "Build",
    body: "Review the log",
    reportId: "last",
    receivedAt: ended.endedAt,
  };

  const offline = {
    ...device,
    status: "offline",
    roster: { ...lastSeen, ended: [{ ...ended, pendingNotice }], stale: true },
  };

  socket.receive(JSON.stringify({ type: "devices.changed", devices: [offline] }));
  expect(current().ended?.[0]?.pendingNotice).toEqual(pendingNotice);
  socket.receive(JSON.stringify({ ...changed, revision: 3, ended }));
  expect(current().ended).toEqual([ended]);
  expect(current()).toMatchObject({ loaded: true, valid: false });

  socket.receive(
    JSON.stringify({
      type: "devices.changed",
      devices: [{ ...offline, roster: { epoch: "after restart", revision: 0 } }],
    }),
  );

  expect(current()).toMatchObject({ loaded: true, ended: [ended], usableAsCurrent: false });

  socket.receive(
    JSON.stringify({ type: "devices.changed", devices: [{ ...device, roster: lastSeen }] }),
  );

  socket.receive(JSON.stringify({ ...changed, revision: 3 }));
  expect(current()).toMatchObject({ sessions: [], ended: [], valid: true });
});
