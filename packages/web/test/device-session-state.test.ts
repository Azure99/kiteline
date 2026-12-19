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
import {
  DeviceSessionState,
  workspaceStatuses,
  type SessionCreation,
} from "../src/devices/workspace-status";
import { ReadController } from "../src/lib/read-controller";
import { rpc } from "../src/lib/api";
import {
  CreatedSessionChecks,
  readEndResult,
  type CheckedSessionCreation,
} from "../src/terminal/use-sessions";
import { serveRpc, succeed, type RpcRequest } from "./support/rpc-http";

const states: DeviceSessionState[] = [];
const connections: BrowserConnection[] = [];
const workspaceId = "workspace";

const original: Session = {
  id: "original",
  workspaceId,
  name: "Original terminal",
  createdAt: "2026-12-16T00:00:00Z",
  historyLines: 5000,
  state: "running",
  webStatus: "available",
  historyGap: false,
};

const elsewhere: Session = {
  ...original,
  id: "elsewhere",
  workspaceId: "other-workspace",
  name: "Other workspace terminal",
  programStatus: { states: ["working"], records: 1 },
};

const created: Session = { ...original, id: "created", name: "Created terminal" };

afterEach(() => {
  for (const state of states.splice(0)) {
    state.dispose();
  }

  for (const connection of connections.splice(0)) {
    connection.dispose();
  }

  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function sessionTable(connection?: BrowserConnection): DeviceSessionState {
  const state = new DeviceSessionState(
    "device",
    new ReadController({ visible: () => true, subscribe: () => () => {} }),
    connection,
  );

  states.push(state);

  return state;
}

test("a complete empty list remains distinguishable from an unread table after going offline", async () => {
  const state = sessionTable();

  expect(state.loaded).toBe(false);
  expect(state.sessions).toEqual([]);
  expect(state.handle.snapshot().valid).toBe(false);

  await serveRpc(
    (request, response) => succeed(response, request, { sessions: [] }),
    async () => {
      state.updateEnabled({ enabled: true });
      await state.handle.idle();
      expect(state.loaded).toBe(true);
      expect(state.sessions).toEqual([]);
      expect(state.handle.snapshot().valid).toBe(true);
      state.updateEnabled({ enabled: false });
      expect(state.loaded).toBe(true);
      expect(state.handle.snapshot().valid).toBe(false);
    },
  );
});

test.each(["current", "stale", "unread"] as const)(
  "creating a session merges one item while preserving a %s table's validity",
  async (condition) => {
    const state = sessionTable();
    let holdLists = condition === "unread";

    await serveRpc(
      (request, response) => {
        if (request.method === "sessions.create") {
          succeed(response, request, created);
        } else if (!holdLists) {
          succeed(response, request, { sessions: [original, elsewhere] });
        }
      },
      async () => {
        state.updateEnabled({ enabled: true });
        if (condition !== "unread") {
          await state.handle.idle();
        }

        holdLists = true;
        if (condition === "stale") {
          state.handle.cancel();
        }

        const changes = vi.fn();

        state.subscribe(changes);
        const result = await state.createSession(workspaceId);

        expect(result).toEqual({ session: created });

        expect(state.sessions).toEqual(
          condition === "unread" ? [created] : [original, elsewhere, created],
        );

        expect(state.loaded).toBe(condition !== "unread");
        expect(state.handle.snapshot().valid).toBe(condition === "current");
        expect(changes).toHaveBeenCalled();
      },
    );
  },
);

test("rename and end merge their successful results without replacing other workspaces", async () => {
  const state = sessionTable();
  let holdLists = false;
  const renamed = { ...original, name: "Renamed terminal" };

  await serveRpc(
    (request, response) => {
      if (request.method === "sessions.rename") {
        succeed(response, request, renamed);
      } else if (request.method === "sessions.end") {
        succeed(response, request, { ended: true });
      } else if (!holdLists) {
        succeed(response, request, { sessions: [original, elsewhere] });
      }
    },
    async () => {
      state.updateEnabled({ enabled: true });
      await state.handle.idle();
      holdLists = true;

      await state.changeSession(workspaceId, {
        kind: "rename",
        sessionId: original.id,
        name: renamed.name,
      });

      expect(state.sessions).toEqual([renamed, elsewhere]);
      expect(state.handle.snapshot().valid).toBe(true);
      await state.changeSession(workspaceId, { kind: "end", sessionId: original.id });
      expect(state.sessions).toEqual([elsewhere]);
      expect(state.handle.snapshot().valid).toBe(true);
    },
  );
});

test("an unconfirmed startup keeps the rejection and ID after an empty workspace check", async (): Promise<void> => {
  const state: DeviceSessionState = sessionTable();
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
      const result: SessionCreation = await state.createSession(workspaceId);

      expect(result.error).toMatchObject({
        code: "unsupported",
        message: "tmux configuration failed",
        outcome: "unknown",
        result: { sessionId: created.id },
      });

      expect(result.session).toBeUndefined();

      expect(requests).toMatchObject([
        { method: "sessions.create", params: { workspaceId } },
        { method: "sessions.list", params: { workspaceId } },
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
    const state: DeviceSessionState = sessionTable();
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
          { deviceId: state.deviceId, workspaceId },
          state.createSession(workspaceId, shortcutId),
        );

        if (!creation.endResultTarget) {
          throw new Error("No lookup target for the unconfirmed creation");
        }

        await expect(readEndResult(creation.endResultTarget)).resolves.toEqual(ended);
        expect(creation.error).toMatchObject({ ...error, outcome: "unknown" });
        expect(creation.session).toBeUndefined();
        expect(state.sessions).toEqual([]);

        expect(requests).toMatchObject([
          { method: "sessions.create", params: { workspaceId, shortcutId } },
          { method: "sessions.list", params: { workspaceId } },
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
    const state: DeviceSessionState = sessionTable();
    const checks: CreatedSessionChecks = new CreatedSessionChecks();
    const methods: string[] = [];

    await serveRpc(
      (request: RpcRequest, response: ServerResponse): void => {
        methods.push(request.method);
        response.end(JSON.stringify({ id: request.id, outcome, error }));
      },
      async (): Promise<void> => {
        const creation: CheckedSessionCreation = await checks.trackCreation(
          { deviceId: state.deviceId, workspaceId },
          state.createSession(workspaceId),
        );

        expect(creation.error).toMatchObject({ ...error, outcome });
        expect(creation.endResultTarget).toBeUndefined();
        expect(methods).toEqual(["sessions.create"]);
      },
    );
  },
);

test("creation confirmation merges only the requested session from its workspace response", async () => {
  const state = sessionTable();
  let holdDeviceLists = false;
  const unrelated = { ...original, id: "unrelated" };
  const confirmations: Record<string, unknown>[] = [];

  await serveRpc(
    (request, response) => {
      if (request.method === "sessions.create") {
        response.end(
          JSON.stringify({
            id: request.id,
            outcome: "unknown",
            error: { code: "io_error", message: "Creation result was not confirmed" },
            result: { sessionId: created.id },
          }),
        );
      } else if (request.params.workspaceId) {
        confirmations.push(request.params);
        succeed(response, request, { sessions: [created, unrelated] });
      } else if (!holdDeviceLists) {
        succeed(response, request, { sessions: [elsewhere] });
      }
    },
    async () => {
      state.updateEnabled({ enabled: true });
      await state.handle.idle();
      holdDeviceLists = true;
      const result = await state.createSession(workspaceId);

      expect(result.session).toEqual(created);
      expect(result.error).toMatchObject({ message: "Creation result was not confirmed" });
      expect(confirmations).toEqual([{ workspaceId }]);
      expect(state.sessions).toEqual([elsewhere, created]);
      expect(state.loaded).toBe(true);
      expect(state.handle.snapshot().valid).toBe(true);
    },
  );
});

test("visible consumers share one 15-second fallback and one dismissible list error", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const state = sessionTable();
  let requests = 0;
  let fail = false;

  await serveRpc(
    (request, response) => {
      requests++;
      if (fail) {
        response.end(
          JSON.stringify({
            id: request.id,
            outcome: "failed",
            error: { code: "io_error", message: "List failed" },
          }),
        );
      } else {
        succeed(response, request, { sessions: [original] });
      }
    },
    async () => {
      state.updateEnabled({ enabled: true });
      await state.handle.idle();
      const stopTerminal = state.observeVisible();
      const stopDetail = state.observeVisible();

      vi.advanceTimersByTime(15_000);
      await state.handle.idle();
      expect(requests).toBe(2);
      stopTerminal();
      fail = true;
      vi.advanceTimersByTime(15_000);
      await state.handle.idle();
      expect(requests).toBe(3);
      const terminal = vi.fn();
      const comment = vi.fn();

      state.subscribe(terminal);
      state.subscribe(comment);
      const error = state.handle.snapshot().error;

      expect(error).toMatchObject({ message: "List failed" });
      state.handle.dismissError(error);
      expect(state.handle.snapshot().error).toBeUndefined();
      expect(terminal).toHaveBeenCalledOnce();
      expect(comment).toHaveBeenCalledOnce();
      stopDetail();
      vi.advanceTimersByTime(15_000);
      await state.handle.idle();
      expect(requests).toBe(3);
    },
  );
});

test.each(["never connected", "connected then lost"] as const)(
  "HTTP results remain usable with WS %s, while a lost connection revokes old confirmation",
  async (condition) => {
    const device: Device = { id: "device", name: "Device", status: "online", lastSeenAt: null };
    const socket = new FakeSocket();

    const connection = new BrowserConnection({
      devices: async () => ({ devices: [device] }),
      socket: () => socket.transport,
      visible: () => false,
      compatible: () => true,
      message: () => {},
      opened: () => {},
    });

    connections.push(connection);
    connection.start();
    await Promise.resolve();
    let holdLists = false;

    await serveRpc(
      (request, response) => {
        if (request.method === "sessions.create") {
          succeed(response, request, created);
        } else if (!holdLists) {
          succeed(response, request, { sessions: [original, elsewhere] });
        }
      },
      async () => {
        const state = sessionTable(connection);

        state.updateEnabled({ enabled: true });
        await state.handle.idle();
        expect(state.handle.snapshot().valid).toBe(true);
        if (condition === "connected then lost") {
          socket.open();
        }

        holdLists = true;
        socket.closed();
        expect(connection.snapshot().status).toBe("disconnected");
        expect(state.loaded).toBe(true);
        expect(state.sessions).toEqual([original, elsewhere]);
        expect(state.handle.snapshot().valid).toBe(condition === "never connected");
        if (condition === "connected then lost") {
          await state.createSession(workspaceId);
          expect(state.sessions).toEqual([original, elsewhere, created]);
          expect(state.handle.snapshot().valid).toBe(false);
        }
      },
    );
  },
);

test.each([
  { connectionLoss: "events only", httpAvailable: true },
  { connectionLoss: "events and HTTP", httpAvailable: false },
])(
  "$connectionLoss disconnect rereads once, keeps the visible fallback and rereads once on reconnect",
  async ({ httpAvailable }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const events = new EventTarget();
    const sockets: FakeSocket[] = [];
    const device: Device = { id: "device", name: "Device", status: "online", lastSeenAt: null };

    const connection = new BrowserConnection({
      devices: async () => ({ devices: [device] }),
      socket: () => {
        const socket = new FakeSocket();

        sockets.push(socket);

        return socket.transport;
      },
      visible: () => false,
      compatible: () => true,
      message: () => {},
      opened: (detail) => events.dispatchEvent(new CustomEvent("connected", { detail })),
    });

    connections.push(connection);
    connection.start();
    await Promise.resolve();
    sockets[0]!.open();
    let requests = 0;
    let failLists = false;

    await serveRpc(
      (request, response) => {
        requests++;
        expect(request.method).toBe("sessions.list");
        if (failLists) {
          response.writeHead(503).end("Connection unavailable");
        } else {
          succeed(response, request, { sessions: [original] });
        }
      },
      async () => {
        const fetchRequests = vi.spyOn(globalThis, "fetch");

        const controller = new ReadController({
          visible: () => true,
          subscribe(recovered) {
            events.addEventListener("connected", recovered);

            return () => events.removeEventListener("connected", recovered);
          },
          confirmConnection: async () => connection.snapshot().status === "connected",
        });

        const state = new DeviceSessionState(device.id, controller, connection);

        states.push(state);
        await state.handle.idle();
        expect(requests).toBe(1);
        expect(state.view()).toMatchObject({ loaded: true, valid: true, usableAsCurrent: true });
        const stopVisible = state.observeVisible();

        failLists = !httpAvailable;
        sockets[0]!.closed();
        await state.handle.idle();
        expect(requests).toBe(2);

        expect(state.view()).toMatchObject({
          loaded: true,
          valid: httpAvailable,
          usableAsCurrent: false,
          error: undefined,
          sessions: [original],
        });

        for (const elapsed of [15_000, 15_000, 2000]) {
          await vi.advanceTimersByTimeAsync(elapsed);
          await state.handle.idle();
          expect(state.view().valid).toBe(httpAvailable);
          expect(state.view().error).toBeUndefined();
        }

        expect(requests).toBe(4);
        expect(fetchRequests).toHaveBeenCalledTimes(4);
        failLists = false;
        await vi.advanceTimersByTimeAsync(1500);
        sockets.at(-1)!.open();
        expect(connection.snapshot().status).toBe("connected");
        await state.handle.idle();
        expect(requests).toBe(5);

        expect(fetchRequests.mock.calls.map(([, options]) => options?.signal?.aborted)).toEqual([
          false,
          false,
          false,
          false,
          false,
        ]);

        expect(state.view()).toMatchObject({ loaded: true, valid: true, usableAsCurrent: true });
        stopVisible();
      },
    );
  },
);

test("recovery keeps the previous business error, and device enablement keeps the new error until success", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const events = new EventTarget();
  const sockets: FakeSocket[] = [];
  const device: Device = { id: "device", name: "Device", status: "online", lastSeenAt: null };

  const connection = new BrowserConnection({
    devices: async () => ({ devices: [device] }),
    socket: () => {
      const socket = new FakeSocket();

      sockets.push(socket);

      return socket.transport;
    },
    visible: () => false,
    compatible: () => true,
    message: () => {},
    opened: (detail) => events.dispatchEvent(new CustomEvent("connected", { detail })),
  });

  connections.push(connection);
  connection.start();
  await Promise.resolve();
  sockets[0]!.open();
  let outcome: "success" | "disconnect-error" | "reconnect-error" = "success";
  const reconnectReceived = deferred<void>();
  const releaseReconnect = deferred<void>();

  await serveRpc(
    (request, response) => {
      expect(request.method).toBe("sessions.list");
      const receivedOutcome = outcome;

      if (receivedOutcome === "success") {
        succeed(response, request, { sessions: [original] });

        return;
      }

      const rejectList = (): void => {
        response.end(
          JSON.stringify({
            id: request.id,
            outcome: "failed",
            error: { code: "invalid_argument", message: receivedOutcome },
          }),
        );
      };

      if (receivedOutcome === "reconnect-error") {
        reconnectReceived.resolve();
        void releaseReconnect.promise.then(rejectList);
      } else {
        rejectList();
      }
    },
    async () => {
      const fetchRequests = vi.spyOn(globalThis, "fetch");

      const controller = new ReadController({
        visible: () => true,
        subscribe(recovered) {
          events.addEventListener("connected", recovered);

          return () => events.removeEventListener("connected", recovered);
        },
      });

      const state = new DeviceSessionState(device.id, controller, connection);

      states.push(state);
      await state.handle.idle();
      outcome = "disconnect-error";
      sockets[0]!.closed();
      await state.handle.idle();
      const previousError = state.view().error;

      expect(previousError).toMatchObject({ message: "disconnect-error" });
      await vi.advanceTimersByTimeAsync(1500);
      outcome = "reconnect-error";
      sockets[1]!.open();
      expect(state.view()).toMatchObject({ valid: false, error: previousError });
      await reconnectReceived.promise;
      expect(fetchRequests).toHaveBeenCalledTimes(3);
      releaseReconnect.resolve();
      await state.handle.idle();
      const currentError = state.view().error;

      expect(currentError).toMatchObject({ message: "reconnect-error" });

      sockets[1]!.receive(
        JSON.stringify({ type: "devices.changed", devices: [{ ...device, status: "offline" }] }),
      );

      expect(state.view()).toMatchObject({ valid: false, error: currentError });
      expect(fetchRequests).toHaveBeenCalledTimes(3);
      outcome = "success";
      sockets[1]!.receive(JSON.stringify({ type: "devices.changed", devices: [device] }));
      await state.handle.idle();
      expect(fetchRequests).toHaveBeenCalledTimes(4);
      expect(state.view()).toMatchObject({ valid: true, error: undefined });
      sockets[1]!.receive(JSON.stringify({ type: "devices.changed", devices: [device] }));
      await state.handle.idle();
      expect(fetchRequests).toHaveBeenCalledTimes(4);

      expect(fetchRequests.mock.calls.map(([, options]) => options?.signal?.aborted)).toEqual([
        false,
        false,
        false,
        false,
      ]);
    },
  );
});

test.each(["before first open", "already connected", "with an offline device"] as const)(
  "a table created %s waits for visible recovery before enabling its dependent and rejects an old HTTP receipt",
  async (initialConnection) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const events = new EventTarget();
    const sockets: FakeSocket[] = [];

    let device: Device = {
      id: "device",
      name: "Device",
      status: initialConnection === "with an offline device" ? "offline" : "online",
      lastSeenAt: null,
    };

    const connection = new BrowserConnection({
      devices: async () => ({ devices: [device] }),
      socket: () => {
        const socket = new FakeSocket();

        sockets.push(socket);

        return socket.transport;
      },
      visible: () => false,
      compatible: () => true,
      message: () => {},
      opened: (detail) => events.dispatchEvent(new CustomEvent("connected", { detail })),
    });

    connections.push(connection);
    connection.start();
    await Promise.resolve();
    if (initialConnection !== "before first open") {
      sockets[0]!.open();
    }

    let visible = true;
    let listMode: "ordinary" | "old-read" | "current-read" = "ordinary";
    const oldReadReceived = deferred<void>();
    const releaseOldRead = deferred<void>();
    const currentReadReceived = deferred<void>();
    const releaseCurrentRead = deferred<void>();
    const trace: string[] = [];
    const confirmed = { ...original, name: "Confirmed after recovery" };
    const obsolete = { ...original, name: "Obsolete receipt" };

    await serveRpc(
      (request, response) => {
        expect(request.method).toBe("sessions.list");
        if (request.params.workspaceId) {
          trace.push("dependent");
          succeed(response, request, { sessions: [confirmed] });

          return;
        }

        trace.push("table");
        if (listMode === "old-read") {
          oldReadReceived.resolve();

          void releaseOldRead.promise.then(() =>
            succeed(response, request, { sessions: [obsolete] }),
          );
        } else if (listMode === "current-read") {
          currentReadReceived.resolve();

          void releaseCurrentRead.promise.then(() =>
            succeed(response, request, { sessions: [confirmed] }),
          );
        } else {
          succeed(response, request, { sessions: [original] });
        }
      },
      async () => {
        const fetchRequests = vi.spyOn(globalThis, "fetch");

        const controller = new ReadController({
          visible: () => visible,
          subscribe(recovered, visibility) {
            events.addEventListener("connected", recovered);
            events.addEventListener("visible", visibility);

            return () => {
              events.removeEventListener("connected", recovered);
              events.removeEventListener("visible", visibility);
            };
          },
        });

        const state = new DeviceSessionState(device.id, controller, connection);

        states.push(state);
        await state.handle.idle();
        if (initialConnection === "with an offline device") {
          expect(fetchRequests).not.toHaveBeenCalled();
          expect(state.view()).toMatchObject({ loaded: false, valid: false });
          device = { ...device, status: "online" };
          sockets[0]!.receive(JSON.stringify({ type: "devices.changed", devices: [device] }));
          await state.handle.idle();
        }

        expect(fetchRequests).toHaveBeenCalledTimes(1);
        if (initialConnection === "before first open") {
          sockets[0]!.open();
          await state.handle.idle();
          expect(fetchRequests).toHaveBeenCalledTimes(2);
        }

        expect(state.view()).toMatchObject({ valid: true, usableAsCurrent: true });
        const dependentResults: Session[][] = [];

        const dependent = state.register(workspaceId, original.id, {
          enabled: true,
          read: ({ signal }) => rpc("device", "sessions.list", { workspaceId }, signal),
          receive: ({ sessions }) => dependentResults.push(sessions),
        });

        await dependent.idle();
        expect(dependentResults).toEqual([[confirmed]]);
        listMode = "old-read";
        const oldRefresh = state.handle.refresh();

        await oldReadReceived.promise;
        const oldSignal = fetchRequests.mock.calls.at(-1)?.[1]?.signal;
        const requestsBeforeHiding = fetchRequests.mock.calls.length;

        visible = false;
        events.dispatchEvent(new Event("visible"));
        sockets[0]!.closed();
        await vi.advanceTimersByTimeAsync(1500);
        sockets[1]!.open();
        await state.handle.idle();
        expect(oldSignal?.aborted).toBe(true);
        expect(fetchRequests).toHaveBeenCalledTimes(requestsBeforeHiding);
        expect(state.view()).toMatchObject({ valid: false, usableAsCurrent: false });
        expect(dependent.enabled).toBe(false);
        trace.length = 0;
        listMode = "current-read";
        visible = true;
        events.dispatchEvent(new Event("visible"));
        await currentReadReceived.promise;
        expect(trace).toEqual(["table"]);
        expect(dependent.enabled).toBe(false);
        releaseOldRead.resolve();
        await oldRefresh;
        expect(state.sessions).toEqual([original]);
        expect(state.view().valid).toBe(false);
        releaseCurrentRead.resolve();
        await state.handle.idle();
        await dependent.idle();
        expect(trace).toEqual(["table", "dependent"]);
        expect(state.sessions).toEqual([confirmed]);
        expect(dependentResults).toEqual([[confirmed], [confirmed]]);
        expect(state.view()).toMatchObject({ valid: true, error: undefined });
        const requestsBeforeDisposal = fetchRequests.mock.calls.length;

        state.dispose();
        sockets[1]!.receive(JSON.stringify({ type: "devices.changed", devices: [device] }));
        expect(fetchRequests).toHaveBeenCalledTimes(requestsBeforeDisposal);
        expect(dependent.snapshot().valid).toBe(false);
      },
    );
  },
);

test.each(["create", "rename", "end"] as const)(
  "a %s during the visible refresh keeps another workspace's badge current throughout the write",
  async (operation) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const state = sessionTable();

    const device: Device = {
      id: "device",
      name: "Device",
      status: "online",
      lastSeenAt: null,
      snapshot: {
        schemaVersion: 1,
        revision: 1,
        workspaces: [
          { id: workspaceId, name: "Workspace", path: "/workspace" },
          { id: elsewhere.workspaceId, name: "Other workspace", path: "/other-workspace" },
        ],
        shortcuts: [],
        settings: { historyLines: 5000 },
      },
    };

    const renamed = { ...original, name: "Renamed during refresh" };
    const refreshReceived = deferred<void>();
    const writeReceived = deferred<void>();
    const releaseWrite = deferred<void>();
    const refillReceived = deferred<void>();
    let holdLists = false;
    let writeCompleted = false;
    const observations: Array<boolean | undefined> = [];

    const observeBadge = (): void => {
      const statuses = workspaceStatuses(
        [device],
        { device: { sessions: state.sessions, usableAsCurrent: state.handle.snapshot().valid } },
        [],
      );

      observations.push(statuses.get(`device/${elsewhere.workspaceId}`)?.stale);
    };

    await serveRpc(
      (request, response) => {
        if (request.method === "sessions.list") {
          if (!holdLists) {
            succeed(response, request, { sessions: [original, elsewhere] });
          } else if (writeCompleted) {
            refillReceived.resolve();
            let sessions = [original, elsewhere];

            if (operation === "create") {
              sessions = [...sessions, created];
            }

            if (operation === "rename") {
              sessions = [renamed, elsewhere];
            }

            if (operation === "end") {
              sessions = [elsewhere];
            }

            succeed(response, request, { sessions });
          } else {
            refreshReceived.resolve();
          }

          return;
        }

        writeReceived.resolve();

        void releaseWrite.promise.then(() => {
          writeCompleted = true;
          if (operation === "create") {
            succeed(response, request, created);
          }

          if (operation === "rename") {
            succeed(response, request, renamed);
          }

          if (operation === "end") {
            succeed(response, request, { ended: true });
          }
        });
      },
      async () => {
        state.updateEnabled({ enabled: true });
        await state.handle.idle();
        state.subscribe(observeBadge);
        observeBadge();
        const stopVisible = state.observeVisible();

        holdLists = true;
        vi.advanceTimersByTime(15_000);
        await refreshReceived.promise;
        let mutation: Promise<SessionCreation | void>;

        if (operation === "create") {
          mutation = state.createSession(workspaceId);
        } else if (operation === "rename") {
          mutation = state.changeSession(workspaceId, {
            kind: "rename",
            sessionId: original.id,
            name: renamed.name,
          });
        } else {
          mutation = state.changeSession(workspaceId, { kind: "end", sessionId: original.id });
        }

        await writeReceived.promise;
        observeBadge();
        releaseWrite.resolve();
        await mutation;
        await refillReceived.promise;
        await state.handle.idle();
        observeBadge();
        stopVisible();
        expect(observations.every((stale) => stale === false)).toBe(true);
        expect(state.handle.snapshot().valid).toBe(true);
        expect(state.sessions).toContainEqual(elsewhere);
      },
    );
  },
);
