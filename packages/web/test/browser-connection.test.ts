import { afterEach, expect, test, vi, type Mock } from "vitest";
import type { Device } from "@kiteline/shared/protocol";
import { BrowserConnection } from "../src/lib/browser-connection";
import { FakeSocket, deferred } from "./connection-transport";

const connections: BrowserConnection[] = [];
const unansweredProbeTimeoutMs = 10_000;
const pingIntervalMs = 15_000;
const establishmentTimeoutMs = 30_000;
const reconnectDelayMs = 1500;
const elapsedBeforeEarlyProbeMs = 9000;

afterEach(() => {
  connections.splice(0).forEach((connection) => connection.dispose());
  vi.useRealTimers();
});

function fixture(
  load = vi.fn(async (_signal: AbortSignal): Promise<{ devices: Device[] }> => ({ devices: [] })),
): {
  connection: BrowserConnection;
  sockets: FakeSocket[];
  terminal: {
    inbound: Mock<Parameters<BrowserConnection["observeTerminal"]>[0]["inbound"]>;
    disconnected: Mock<() => void>;
    disconnect: Mock<() => void>;
  };
  options: {
    devices: Mock<(signal: AbortSignal) => Promise<{ devices: Device[] }>>;
    socket: () => FakeSocket["transport"];
    visible: () => boolean;
    compatible: Mock<() => boolean>;
    message: Mock<ConstructorParameters<typeof BrowserConnection>[0]["message"]>;
    opened: Mock<ConstructorParameters<typeof BrowserConnection>[0]["opened"]>;
  };
  hide: () => void;
  show: () => void;
} {
  vi.useFakeTimers();
  const sockets: FakeSocket[] = [];
  const terminal = { inbound: vi.fn(), disconnected: vi.fn(), disconnect: vi.fn() };
  let visible = true;

  const options = {
    devices: load,
    socket: () => {
      const socket = new FakeSocket();

      sockets.push(socket);

      return socket.transport;
    },
    visible: () => visible,
    compatible: vi.fn(() => true),
    message: vi.fn(),
    opened: vi.fn(),
  };

  const connection = new BrowserConnection(options);

  connection.observeTerminal(terminal);
  connections.push(connection);
  connection.start();

  return {
    connection,
    sockets,
    terminal,
    options,
    hide: () => {
      visible = false;
    },
    show: () => {
      visible = true;
      connection.refreshWatchesAndProbe();
    },
  };
}

async function opened(f: ReturnType<typeof fixture>): Promise<FakeSocket> {
  await Promise.resolve();
  f.sockets.at(-1)!.open();

  return f.sockets.at(-1)!;
}

test("visible probes, online/error probes and visibility do not extend the first ten seconds", async () => {
  const f = fixture();
  const socket = await opened(f);

  expect(socket.send).toHaveBeenCalledWith('{"type":"ping"}');
  await vi.advanceTimersByTimeAsync(elapsedBeforeEarlyProbeMs);
  f.connection.probe();
  f.show();
  await vi.advanceTimersByTimeAsync(unansweredProbeTimeoutMs - elapsedBeforeEarlyProbeMs - 1);
  expect(socket.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(socket.close).toHaveBeenCalledOnce();
  expect(f.terminal.disconnect).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(reconnectDelayMs);
  expect(f.sockets).toHaveLength(2);
});

test("every inbound frame clears the deadline but only pong is reported as pong", async () => {
  const f = fixture();
  const socket = await opened(f);

  await vi.advanceTimersByTimeAsync(elapsedBeforeEarlyProbeMs);
  socket.receive('{"type":"tasks.changed","deviceId":"device"}');
  await vi.advanceTimersByTimeAsync(pingIntervalMs - elapsedBeforeEarlyProbeMs);
  expect(socket.close).not.toHaveBeenCalled();
  expect(socket.send.mock.calls.filter(([data]) => data === '{"type":"ping"}')).toHaveLength(2);
  socket.receive('{"type":"pong"}');
  expect(f.terminal.inbound.mock.calls.map(([frame]) => frame.pong)).toEqual([false, true]);
  f.hide();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(socket.close).not.toHaveBeenCalled();
  expect(socket.send.mock.calls.filter(([data]) => data === '{"type":"ping"}')).toHaveLength(2);
  f.show();
  expect(socket.send.mock.calls.filter(([data]) => data === '{"type":"ping"}')).toHaveLength(3);
});

test("an explicit event close only reconnects events, retains devices, and ignores old callbacks", async () => {
  const devices: Device[] = [{ id: "d", name: "Device", status: "online", lastSeenAt: null }];
  const f = fixture(vi.fn(async () => ({ devices })));
  const socket = await opened(f);

  const loaded = f.connection.snapshot().devices;

  socket.closed();
  expect(f.connection.snapshot()).toMatchObject({ status: "disconnected", devices });
  expect(f.connection.snapshot().devices).toBe(loaded);
  expect(devices[0]!.status).toBe("online");
  expect(f.terminal.disconnect).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(reconnectDelayMs);
  socket.receive('{"type":"pong"}');
  socket.open();
  socket.error();
  expect(f.terminal.inbound).not.toHaveBeenCalled();
  expect(f.sockets).toHaveLength(2);
  f.sockets[1]!.open();
  f.connection.watch({ deviceId: "d", workspaceId: "w", path: "." });

  expect(f.sockets[1]!.send).toHaveBeenLastCalledWith(
    '{"type":"watch.set","targets":[{"deviceId":"d","workspaceId":"w","path":"."}]}',
  );
});

test("an initial fetch failure keeps rosters unknown until a successful empty response", async (): Promise<void> => {
  const load = vi.fn(async (_signal: AbortSignal) => ({ devices: [] }));

  load.mockRejectedValueOnce(new TypeError("No connection"));
  const { connection } = fixture(load);

  await vi.advanceTimersByTimeAsync(0);
  expect(connection.snapshot().status).toBe("disconnected");
  expect(connection.snapshot().rosters).toBeUndefined();

  await vi.advanceTimersByTimeAsync(reconnectDelayMs);
  expect(connection.snapshot().rosters).toEqual({});
});

test("both event establishment steps time out and late HTTP results cannot replace snapshots", async () => {
  const first = deferred<{ devices: Device[] }>();
  const load = vi.fn((_signal: AbortSignal) => first.promise);
  const f = fixture(load);

  await vi.advanceTimersByTimeAsync(establishmentTimeoutMs);
  expect(load.mock.calls[0]![0].aborted).toBe(true);
  load.mockImplementation(async () => ({ devices: [] }));
  await vi.advanceTimersByTimeAsync(reconnectDelayMs);
  first.resolve({ devices: [{ id: "old", name: "Old", status: "online", lastSeenAt: null }] });
  await Promise.resolve();
  expect(f.connection.snapshot().devices).toEqual([]);
  await vi.advanceTimersByTimeAsync(establishmentTimeoutMs);
  expect(f.sockets[0]!.close).toHaveBeenCalledOnce();
  expect(f.terminal.disconnect).not.toHaveBeenCalled();
});

test("an incompatible version keeps the initial recovery list without polling it", async () => {
  const result = deferred<{ devices: Device[] }>();
  const f = fixture(vi.fn(() => result.promise));

  expect(f.connection.snapshot()).toEqual({ status: "pending", connectionGeneration: 0 });
  f.options.compatible.mockReturnValue(false);
  f.connection.versionChanged();
  result.resolve({ devices: [] });
  await Promise.resolve();
  expect(f.connection.snapshot()).toMatchObject({ status: "disconnected", devices: [] });
  await vi.advanceTimersByTimeAsync(establishmentTimeoutMs);
  expect(f.options.devices).toHaveBeenCalledOnce();
  expect(f.sockets).toHaveLength(0);
});

test.each(["connected", "reconnecting"])(
  "a version mismatch while %s pauses retries until a compatible response arrives",
  async (state) => {
    const browser = fixture();
    const socket = await opened(browser);

    if (state === "reconnecting") {
      socket.closed();
    }

    browser.options.compatible.mockReturnValue(false);
    browser.connection.versionChanged();
    expect(socket.close).toHaveBeenCalledOnce();
    expect(browser.connection.snapshot().status).toBe("disconnected");
    await vi.advanceTimersByTimeAsync(establishmentTimeoutMs);
    expect(browser.options.devices).toHaveBeenCalledOnce();

    browser.options.compatible.mockReturnValue(true);
    browser.connection.versionChanged();
    await vi.advanceTimersByTimeAsync(reconnectDelayMs);
    expect(browser.sockets).toHaveLength(2);
    browser.sockets.at(-1)!.open();
    expect(browser.connection.snapshot().status).toBe("connected");
  },
);

test("dispose forgets devices from the previous login", async () => {
  const f = fixture();

  await opened(f);
  f.connection.dispose();
  expect(f.connection.snapshot()).toEqual({ status: "pending", connectionGeneration: 0 });
});

test("opened distinguishes the first successful handshake from every later connection", async () => {
  const current = fixture();
  const socket = await opened(current);

  expect(current.options.opened).toHaveBeenLastCalledWith({ initial: true });
  expect(current.connection.snapshot().connectionGeneration).toBe(0);
  socket.closed();
  expect(current.connection.snapshot().connectionGeneration).toBe(1);
  await vi.advanceTimersByTimeAsync(reconnectDelayMs);
  current.sockets.at(-1)!.error();
  expect(current.connection.snapshot().connectionGeneration).toBe(1);
  await vi.advanceTimersByTimeAsync(reconnectDelayMs);
  current.sockets.at(-1)!.open();
  expect(current.options.opened).toHaveBeenLastCalledWith({ initial: false });
  expect(current.connection.snapshot().connectionGeneration).toBe(2);

  const failedFirstAttempt = fixture();

  await Promise.resolve();
  failedFirstAttempt.sockets.at(-1)!.error();
  await vi.advanceTimersByTimeAsync(reconnectDelayMs);
  failedFirstAttempt.sockets.at(-1)!.open();

  expect(failedFirstAttempt.options.opened).toHaveBeenCalledExactlyOnceWith({
    initial: true,
  });

  expect(failedFirstAttempt.connection.snapshot().connectionGeneration).toBe(0);
});
