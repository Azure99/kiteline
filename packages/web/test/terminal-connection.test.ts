import { afterEach, expect, test, vi, type Mock } from "vitest";
import { ApiError, createApiClient } from "@kiteline/shared/protocol/client";
import type { ChannelReady, TerminalMeta } from "@kiteline/shared/protocol";
import { TerminalConnection } from "../src/terminal/connection";
import { FakeSocket, deferred } from "./connection-transport";

const connections: TerminalConnection[] = [];
const establishmentTimeoutMs = 30_000;

afterEach(() => {
  connections.splice(0).forEach((connection) => connection.dispose());
  vi.useRealTimers();
});

function fixture(): {
  options: {
    open: Mock<(signal: AbortSignal) => Promise<ChannelReady<TerminalMeta>>>;
    socket: () => FakeSocket["transport"];
    cancel: Mock<(channelId: string) => void>;
    message: Mock<(data: ArrayBuffer | string) => void>;
    failed: Mock<(error: unknown, failure: { transport: boolean }) => void>;
  };
  socket: FakeSocket;
  channel: ReturnType<typeof deferred<ChannelReady<TerminalMeta>>>;
  connection: TerminalConnection;
  opened: () => void;
} {
  vi.useFakeTimers();
  const socket = new FakeSocket();
  const channel = deferred<ChannelReady<TerminalMeta>>();

  const options = {
    open: vi.fn((_signal: AbortSignal) => channel.promise),
    socket: () => socket.transport,
    cancel: vi.fn(),
    message: vi.fn(),
    failed: vi.fn(),
  };

  const connection = new TerminalConnection(options);

  connections.push(connection);
  void connection.start();

  const opened = () =>
    channel.resolve({ channelId: "channel", meta: { terminalInputBytes: 1024 } });

  return { options, socket, channel, connection, opened };
}

test("a timed out channel request ignores and cancels its late success", async () => {
  const f = fixture();

  await vi.advanceTimersByTimeAsync(establishmentTimeoutMs);
  expect(f.options.open.mock.calls[0]![0].aborted).toBe(true);
  expect(f.options.failed).toHaveBeenCalledExactlyOnceWith(undefined, { transport: true });
  f.opened();
  await Promise.resolve();
  expect(f.options.cancel).toHaveBeenCalledExactlyOnceWith("channel");
  expect(f.socket.onmessage).toBeNull();
});

test("the second deadline includes restoration and does not finish at WebSocket open", async () => {
  const f = fixture();

  f.opened();
  await Promise.resolve();
  f.socket.open();
  await vi.advanceTimersByTimeAsync(establishmentTimeoutMs);
  expect(f.socket.close).toHaveBeenCalledOnce();
  expect(f.options.failed).toHaveBeenCalledExactlyOnceWith(undefined, { transport: true });
  f.socket.receive("late ready");
  f.socket.closed();
  f.socket.error();
  expect(f.options.message).not.toHaveBeenCalled();
  expect(f.options.failed).toHaveBeenCalledOnce();
});

test.each(["closed", "error"] as const)(
  "ready clears the restoration deadline and %s reports transport failure",
  async (event) => {
    const f = fixture();

    f.opened();
    await Promise.resolve();
    f.connection.ready();
    f.connection.renewRestoreDeadline();
    await vi.advanceTimersByTimeAsync(establishmentTimeoutMs);
    expect(f.options.failed).not.toHaveBeenCalled();
    f.socket[event]();
    expect(f.options.failed).toHaveBeenCalledExactlyOnceWith(undefined, { transport: true });
  },
);

test.each([
  "offline",
  "not_found",
  "unauthenticated",
  "forbidden",
  "recording_unavailable",
  "limit_exceeded",
  "timeout",
])("HTTP %s keeps its structured reason", async (code) => {
  const f = fixture();
  const error = new ApiError(code, code);

  f.channel.reject(error);
  await Promise.resolve();
  expect(f.options.failed).toHaveBeenCalledExactlyOnceWith(error, { transport: false });
});

test.each([
  [503, "offline"],
  [504, "timeout"],
  [503, "io_error"],
  [429, "limit_exceeded"],
])("HTTP %s %s remains structured through the actual API client", async (status, code) => {
  const error = { code, message: "server diagnosis", details: { reason: "server" } };

  const client = createApiClient({
    request: async (_path, _options, consume) =>
      consume(new Response(JSON.stringify({ error }), { status })),
    newId: () => "test",
  });

  const failed = vi.fn();

  const connection = new TerminalConnection({
    open: (signal) =>
      client.openChannel(
        "device",
        "terminal.attach",
        { workspaceId: "work", sessionId: "session" },
        signal,
      ),
    socket: () => new FakeSocket().transport,
    cancel: vi.fn(),
    message: vi.fn(),
    failed,
  });

  connections.push(connection);
  await connection.start();

  expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(error), {
    transport: false,
  });
});

test("a lost HTTP response is transport failure through the actual API client", async () => {
  const client = createApiClient({
    request: async () => {
      throw new TypeError("Failed to fetch");
    },
    newId: () => "test",
  });

  const failed = vi.fn();

  const connection = new TerminalConnection({
    open: (signal) =>
      client.openChannel(
        "device",
        "terminal.attach",
        { workspaceId: "work", sessionId: "session" },
        signal,
      ),
    socket: () => new FakeSocket().transport,
    cancel: vi.fn(),
    message: vi.fn(),
    failed,
  });

  connections.push(connection);
  await connection.start();

  expect(failed).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ code: "io_error", category: "connection" }),
    { transport: true },
  );
});
