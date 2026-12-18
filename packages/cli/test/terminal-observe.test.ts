import { afterEach, expect, test, vi } from "vitest";
import {
  maxTerminalTimeoutMs,
  AppError,
  type ScreenWaitResult,
  type TerminalScreen,
} from "@kiteline/shared/protocol";
import {
  observeTerminalCommand,
  waitForProgramState,
  waitForText,
  waitForTerminalEnd,
} from "@kiteline/shared/node/cli";
import { parse } from "@kiteline/shared/node/cli";
import { terminalScreen } from "./support/terminal-screen.js";

function screen(seq: number, lines: TerminalScreen["screen"] = []): TerminalScreen {
  return terminalScreen(seq, { screen: lines });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("exit waits carry projection options while advancing past matches, gaps and resets", async () => {
  const ended = { reason: "ended" as const, exitCode: 7, explicit: false, snapshot: screen(14) };
  const requests: unknown[] = [];

  const replies: ScreenWaitResult[] = [
    {
      reason: "matched",
      record: { id: "", state: "done", appearanceSeq: 11 },
      snapshot: screen(11),
    },
    { reason: "gap", retainedAfter: screen(12).position, snapshot: screen(12) },
    { reason: "reset", snapshot: screen(13) },
    ended,
  ];

  const reply = await waitForTerminalEnd(
    { workspaceId: "w", sessionId: "s" },
    {
      wait: async (params) => {
        requests.push(params);
        const next = replies.shift();

        if (!next) {
          throw new Error("A confirmed end must not trigger another read");
        }

        return next;
      },
    },
    { timeoutMs: 60000, tail: 40, attrs: true },
  );

  expect(reply).toEqual(ended);

  expect(requests).toMatchObject([
    { mode: "state", after: undefined },
    { mode: "state", after: screen(11).position },
    { mode: "state", after: screen(12).position },
    { mode: "state", after: screen(13).position },
  ]);

  for (const request of requests) {
    expect(request).toMatchObject({ tail: 40, attrs: true });
  }
});

test.each(
  (["initial", "wait"] as const).flatMap((source) =>
    [undefined, false].flatMap((attrs) => [undefined, 40].map((tail) => ({ source, attrs, tail }))),
  ),
)("$source ended satisfies attrs=$attrs tail=$tail without another read", async (options) => {
  const ended = { reason: "ended" as const, exitCode: 7, explicit: false, snapshot: screen(11) };
  let delivered = false;

  const reply = await waitForTerminalEnd(
    { workspaceId: "w", sessionId: "s" },
    {
      wait: async (params) => {
        if (delivered) {
          throw new Error("Connection lost after the confirmed result");
        }

        if (options.source === "wait" && params.mode === "state" && params.after === undefined) {
          return {
            reason: "matched",
            record: { id: "", state: "done", appearanceSeq: 10 },
            snapshot: screen(10),
          };
        }

        delivered = true;

        return ended;
      },
    },
    { ...options, timeoutMs: 60000 },
  );

  expect(reply).toEqual(ended);
});

test.each(["initial", "wait"] as const)(
  "%s confirmed exit retains the requested style projection without another read",
  async (source) => {
    const ended = { reason: "ended" as const, exitCode: 7, explicit: false, snapshot: screen(11) };
    let delivered = false;

    const reply = await waitForTerminalEnd(
      { workspaceId: "w", sessionId: "s" },
      {
        wait: async (params) => {
          if (delivered) {
            throw new AppError("io_error", "Style projection connection lost");
          }

          if (source === "wait" && params.mode === "state" && params.after === undefined) {
            return {
              reason: "matched",
              record: { id: "", state: "done", appearanceSeq: 10 },
              snapshot: screen(10),
            };
          }

          delivered = true;

          return ended;
        },
      },
      { attrs: true, tail: 40, timeoutMs: 60000 },
    );

    expect(reply).toEqual(ended);
  },
);

test("an ended result without a final screen needs no style projection", async () => {
  const ended = {
    reason: "ended" as const,
    exitCode: 7,
    explicit: false,
    snapshotError: { code: "io_error" as const, message: "Final screen unavailable" },
  };

  let reads = 0;

  expect(
    await waitForTerminalEnd(
      { workspaceId: "w", sessionId: "s" },
      {
        wait: async () => {
          if (reads++) {
            throw new Error("The known screen failure needs no second read");
          }

          return ended;
        },
      },
      { attrs: true, timeoutMs: 60000 },
    ),
  ).toEqual(ended);
});

test("exit waits keep reading after recording becomes unavailable and return a later natural end", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const ended = { reason: "ended" as const, exitCode: 9, explicit: false };
  let reads = 0;

  const waiting = waitForTerminalEnd(
    { workspaceId: "w", sessionId: "s" },
    {
      wait: async () => {
        reads++;
        if (reads === 1) {
          throw new AppError("recording_unavailable", "Recorder stopped");
        }

        return ended;
      },
    },
    { timeoutMs: 15000 },
  );

  await vi.advanceTimersByTimeAsync(9999);
  expect(reads).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(await waiting).toEqual(ended);
  expect(Date.now()).toBe(10000);
});

test("exit waits report recording_unavailable only at the total deadline", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);

  const wait = vi.fn(async (): Promise<never> => {
    throw new AppError("recording_unavailable", "Recorder stopped");
  });

  const waiting = waitForTerminalEnd(
    { workspaceId: "w", sessionId: "s" },
    { wait },
    { timeoutMs: 15000 },
  );

  const rejected = expect(waiting).rejects.toMatchObject({ code: "recording_unavailable" });

  await vi.advanceTimersByTimeAsync(15000);
  await rejected;
  expect(wait).toHaveBeenCalledTimes(3);
});

test("exit waits preserve a transport failure after an earlier recording failure", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const failure = new AppError("io_error", "Connection lost");
  const calls: (number | undefined)[] = [];

  const waiting = waitForTerminalEnd(
    { workspaceId: "w", sessionId: "s" },
    {
      wait: async (params) => {
        calls.push(params.timeoutMs);
        if (calls.length === 1) {
          throw new AppError("recording_unavailable", "Recorder stopped");
        }

        throw failure;
      },
    },
    { timeoutMs: 15000 },
  );

  const rejected = expect(waiting).rejects.toBe(failure);

  await vi.advanceTimersByTimeAsync(10000);
  await rejected;
  expect(calls).toEqual([10000, 5000]);
});

test.each(["matched", "timeout"] as const)(
  "contains %s keeps its result reason after an immediate initial snapshot",
  async (reason) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);

    const snapshot = screen(1, [
      { text: reason === "matched" ? "ready" : "waiting", wrapped: false },
    ]);

    const plan = parse([
      "terminal",
      "wait",
      "--contains",
      "ready",
      "--timeout-ms",
      "1000",
      "--json",
    ]);

    if (plan.command !== "terminal wait") {
      throw new Error("Expected a terminal wait plan");
    }

    const unexpected = async (): Promise<never> => {
      throw new Error("The initial screen must settle this wait without another request");
    };

    await observeTerminalCommand(
      plan,
      { workspaceId: "w", sessionId: "s" },
      {
        snapshot: async () => {
          vi.setSystemTime(1000);

          return { reason: "full", ...snapshot };
        },
        send: unexpected,
        wait: unexpected,
      },
    );

    expect(JSON.parse(String(output.mock.calls[0]![0]))).toEqual({
      outcome: "succeeded",
      result: { reason, snapshot },
    });
  },
);

test.each([2 ** 31, 2 ** 32 - 1, 2 ** 32, Number.MAX_SAFE_INTEGER])(
  "contains accepts a total budget of %s without overflowing the initial snapshot timer",
  async (timeoutMs) => {
    const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const initial = screen(1, [{ text: "MATCH", wrapped: false }]);

    const plan = parse([
      "terminal",
      "wait",
      "--contains",
      "MATCH",
      "--timeout-ms",
      String(timeoutMs),
      "--json",
    ]);

    if (plan.command !== "terminal wait") {
      throw new Error("Expected a terminal wait plan");
    }

    const unexpected = async (): Promise<never> => {
      throw new Error("The initial matching screen must finish the observation");
    };

    await observeTerminalCommand(
      plan,
      { workspaceId: "w", sessionId: "s" },
      {
        snapshot: async (_params, signal) => {
          await new Promise<void>((resolve) => setTimeout(resolve, 20));
          signal?.throwIfAborted();

          return { reason: "full", ...initial };
        },
        send: unexpected,
        wait: unexpected,
      },
      { entry: "local" },
    );

    expect(JSON.parse(String(output.mock.calls[0]![0]))).toMatchObject({
      outcome: "succeeded",
      result: { reason: "matched", snapshot: initial },
    });
  },
);

test("contains joins soft wraps and preserves real newlines", async () => {
  const lines = [
    { text: "hello", wrapped: false },
    { text: "world", wrapped: true },
  ];

  const change = vi.fn(async () => ({ reason: "reset" as const, snapshot: screen(2) }));

  expect((await waitForText(async () => screen(1, lines), change, "helloworld", 1000)).reason).toBe(
    "matched",
  );

  expect(change).not.toHaveBeenCalled();
  lines[1]!.wrapped = false;

  expect((await waitForText(async () => screen(1, lines), change, "helloworld", 1000)).reason).toBe(
    "reset",
  );

  expect(
    (await waitForText(async () => screen(1, lines), change, "hello\nworld", 1000)).reason,
  ).toBe("matched");
});

test("contains rechecks each returned screen and spends one total timeout budget", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const calls: unknown[] = [];

  const pending = waitForText(
    async () => screen(1),
    async (after, timeoutMs) => {
      calls.push({ after, timeoutMs });
      vi.setSystemTime(calls.length === 1 ? 10000 : 15000);

      return { reason: "timeout", snapshot: screen(calls.length + 1) };
    },
    "missing",
    15000,
  );

  await vi.advanceTimersByTimeAsync(200);
  const result = await pending;

  expect(result).toEqual({ reason: "timeout", snapshot: screen(3) });

  expect(calls).toEqual([
    { after: screen(1).position, timeoutMs: 10000 },
    { after: screen(2).position, timeoutMs: 5000 },
  ]);
});

test("contains spaces short responses and includes polling delays in its total deadline", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const requests: { startedAt: number; previousCompletedAt: number; timeoutMs: number }[] = [];
  let completedAt = 0;
  let seq = 0;

  const poll = async (timeoutMs = 1) => {
    await new Promise((resolve) => setTimeout(resolve, Math.min(1, timeoutMs)));
    completedAt = Date.now();

    return screen(++seq);
  };

  const pending = waitForText(
    () => poll(),
    async (_after, timeoutMs) => {
      requests.push({ startedAt: Date.now(), previousCompletedAt: completedAt, timeoutMs });

      return { reason: "changed", snapshot: await poll(timeoutMs) };
    },
    "missing",
    5000,
  );

  await vi.advanceTimersByTimeAsync(5000);
  expect((await pending).reason).toBe("timeout");
  expect(requests.length).toBeGreaterThan(1);
  for (const request of requests) {
    expect(request.startedAt).toBeGreaterThan(request.previousCompletedAt);
    expect(request.timeoutMs).toBeGreaterThan(0);
    expect(request.timeoutMs).toBeLessThanOrEqual(maxTerminalTimeoutMs);
    expect(request.timeoutMs).toBeLessThanOrEqual(5000 - request.startedAt);
  }

  expect(Date.now()).toBe(5000);
});

test("state segments advance only from the prior atomic timeout snapshot", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const calls: unknown[] = [];

  const reply = await waitForProgramState(
    async (after, timeoutMs) => {
      calls.push({ after, timeoutMs });
      vi.setSystemTime(calls.length * 10000);

      return { reason: "timeout", snapshot: screen(calls.length * 20) };
    },
    undefined,
    15000,
  );

  expect(reply).toEqual({ reason: "timeout", snapshot: screen(40) });

  expect(calls).toEqual([
    { after: undefined, timeoutMs: 10000 },
    { after: screen(20).position, timeoutMs: 5000 },
  ]);
});

test.each(["gap", "reset"] as const)(
  "state %s is returned without skipping history",
  async (reason) => {
    const reply: ScreenWaitResult =
      reason === "gap"
        ? { reason, snapshot: screen(20), retainedAfter: { epoch: "e", seq: 10 } }
        : { reason, snapshot: screen(20) };

    const wait = vi.fn(async () => reply);

    expect(await waitForProgramState(wait, { epoch: "e", seq: 1 }, 30000)).toBe(reply);
    expect(wait).toHaveBeenCalledTimes(1);
  },
);
