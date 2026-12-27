import { afterEach, expect, test, vi } from "vitest";
import { ApiError } from "@kiteline/shared/protocol/client";
import { api } from "../src/lib/api";
import { browserConnection } from "../src/lib/browser-connection";
import { ReadController, type ReadHandle } from "../src/lib/read-controller";
import { confirmConnectionHealth } from "../src/lib/read-error";
import { FakeSocket } from "./connection-transport";

const handles: ReadHandle[] = [];
const confirmations: AbortController[] = [];
const unansweredProbeTimeoutMs = 10_000;

afterEach(() => {
  for (const handle of handles.splice(0)) {
    handle.detach();
  }

  for (const confirmation of confirmations.splice(0)) {
    confirmation.abort();
  }

  browserConnection.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

interface ConnectionFixture {
  socket: FakeSocket;
  fetch: ReturnType<typeof vi.fn<typeof fetch>>;
}

async function connectEventTransport(): Promise<ConnectionFixture> {
  vi.useFakeTimers();
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", { visibilityState: "visible", hidden: false });
  vi.stubGlobal("location", new URL("https://kiteline.test"));
  const sockets: FakeSocket[] = [];

  // Only the transport is simulated; the connection and its heartbeat run unchanged.
  vi.stubGlobal(
    "WebSocket",
    class extends FakeSocket {
      constructor() {
        super();
        sockets.push(this);
      }
    },
  );

  const request = vi.fn<typeof fetch>(async () => Response.json({ devices: [] }));

  vi.stubGlobal("fetch", request);
  browserConnection.start();
  await vi.advanceTimersByTimeAsync(0);
  const socket = sockets[0]!;

  socket.open();
  socket.receive('{"type":"pong"}');
  expect(browserConnection.snapshot().status).toBe("connected");

  return { socket, fetch: request };
}

function createHealthCheckController(): AbortController {
  const controller = new AbortController();

  confirmations.push(controller);

  return controller;
}

test("an event received before failure cannot confirm health for that failure", async () => {
  const connection = await connectEventTransport();
  const settled = vi.fn();
  const health = confirmConnectionHealth(createHealthCheckController().signal);

  void health.then(settled);
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).not.toHaveBeenCalled();
  connection.socket.receive('{"type":"tasks.changed","deviceId":"device"}');
  await expect(health).resolves.toBe(true);
});

test("a peer close settles pending health confirmation without waiting for a new connection", async () => {
  const connection = await connectEventTransport();
  const health = confirmConnectionHealth(createHealthCheckController().signal);

  connection.socket.closed();
  await expect(health).resolves.toBe(false);
});

test("an unanswered probe uses the existing heartbeat deadline while the snapshot still looks connected", async () => {
  await connectEventTransport();
  const health = confirmConnectionHealth(createHealthCheckController().signal);
  const settled = vi.fn();

  void health.then(settled);
  await vi.advanceTimersByTimeAsync(unansweredProbeTimeoutMs - 1);
  expect(browserConnection.snapshot().status).toBe("connected");
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await expect(health).resolves.toBe(false);
  expect(browserConnection.snapshot().status).toBe("disconnected");
});

test("cancelling a health confirmation retires it before a late event arrives", async () => {
  const connection = await connectEventTransport();
  const controller = createHealthCheckController();
  const health = confirmConnectionHealth(controller.signal);

  controller.abort();
  await expect(health).resolves.toBe(false);
  connection.socket.receive('{"type":"pong"}');
  const next = confirmConnectionHealth(createHealthCheckController().signal);
  const settled = vi.fn();

  void next.then(settled);
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).not.toHaveBeenCalled();
  connection.socket.receive('{"type":"pong"}');
  await expect(next).resolves.toBe(true);
});

test.each([502, 503, 504])(
  "a non-JSON HTTP %s read waits for a post-failure event before displaying its actual API error",
  async (status) => {
    const connection = await connectEventTransport();

    connection.fetch.mockResolvedValueOnce(new Response("upstream unavailable", { status }));

    const controller = new ReadController({
      visible: () => true,
      subscribe: () => () => undefined,
      confirmConnection: confirmConnectionHealth,
    });

    const handle = controller.register({
      enabled: true,
      read: (io): Promise<unknown> => api("/api/health-test", { signal: io.signal }),
    });

    handles.push(handle);
    await vi.advanceTimersByTimeAsync(0);
    expect(handle.snapshot().busy).toBe(true);
    expect(handle.snapshot().error).toBeUndefined();
    connection.socket.receive('{"type":"pong"}');
    await handle.idle();
    expect(handle.snapshot().error).toBeInstanceOf(ApiError);
    expect(handle.snapshot().error).toMatchObject({ category: "connection", code: "io_error" });
  },
);

test("network loss before the heartbeat detects disconnection never flashes a read error", async () => {
  const connection = await connectEventTransport();

  connection.fetch.mockRejectedValueOnce(new TypeError("Network connection was lost"));

  const controller = new ReadController({
    visible: () => true,
    subscribe: () => () => undefined,
    confirmConnection: confirmConnectionHealth,
  });

  const handle = controller.register({
    enabled: true,
    read: (io): Promise<unknown> => api("/api/health-test", { signal: io.signal }),
  });

  handles.push(handle);
  const errors: unknown[] = [];

  handle.subscribe(() => errors.push(handle.snapshot().error));
  await vi.advanceTimersByTimeAsync(0);
  expect(browserConnection.snapshot().status).toBe("connected");
  expect(handle.snapshot().busy).toBe(true);
  expect(handle.snapshot().error).toBeUndefined();
  await vi.advanceTimersByTimeAsync(unansweredProbeTimeoutMs);
  await handle.idle();
  expect(browserConnection.snapshot().status).toBe("disconnected");
  expect(errors.every((error) => error === undefined)).toBe(true);
  expect(handle.snapshot().error).toBeUndefined();
});
