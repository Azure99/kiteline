import { afterEach, describe, expect, test, vi, type Mock } from "vitest";
import {
  limits,
  maxTerminalTimeoutMs,
  AppError,
  type RpcParams,
  type ScreenWaitResult,
  type TerminalScreen,
  type TerminalPosition,
} from "@kiteline/shared/protocol";
import {
  observeTerminalCommand,
  parse,
  type TerminalObserverRpc,
  type Transport,
  waitForProgramState,
  waitForText,
  waitForTerminalEnd,
} from "@kiteline/shared/node/cli";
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
    { entry: "remote", timeoutMs: 60000, tail: 40, attrs: true },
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
    { ...options, entry: "remote", timeoutMs: 60000 },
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
      { entry: "remote", attrs: true, tail: 40, timeoutMs: 60000 },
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
      { entry: "remote", attrs: true, timeoutMs: 60000 },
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
    { entry: "remote", timeoutMs: 15000 },
  );

  await vi.advanceTimersByTimeAsync(9999);
  expect(reads).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(await waiting).toEqual(ended);
  expect(Date.now()).toBe(10000);
});

test("an unavailable recording after a transport timeout waits for the new segment to end", async (): Promise<void> => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const retryAt: number = limits.interactionTimeout;
  const nextSegmentAt: number = retryAt + maxTerminalTimeoutMs;
  const ended: ScreenWaitResult = { reason: "ended", exitCode: 0, explicit: false };
  const observedAt: number[] = [];

  const waiting: Promise<ScreenWaitResult> = waitForTerminalEnd(
    { workspaceId: "w", sessionId: "s" },
    {
      wait: async (): Promise<ScreenWaitResult> => {
        observedAt.push(Date.now());
        if (observedAt.length === 1) {
          await new Promise<void>((resolve) => setTimeout(resolve, retryAt));
          throw new AppError("timeout", "Device request timed out");
        }

        if (observedAt.length === 2) {
          throw new AppError("recording_unavailable", "Recorder stopped");
        }

        return ended;
      },
    },
    { entry: "remote", timeoutMs: nextSegmentAt + maxTerminalTimeoutMs },
  );

  await vi.advanceTimersByTimeAsync(nextSegmentAt);
  expect(observedAt).toEqual([0, retryAt, nextSegmentAt]);
  expect(await waiting).toEqual(ended);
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
    { entry: "remote", timeoutMs: 15000 },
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
    { entry: "remote", timeoutMs: 15000 },
  );

  const rejected = expect(waiting).rejects.toBe(failure);

  await vi.advanceTimersByTimeAsync(10000);
  await rejected;
  expect(calls).toEqual([10000, 5000]);
});

interface ReplyWindow {
  entry: Transport;
  graceMs: number;
}

const replyWindows: ReplyWindow[] = [
  { entry: "local", graceMs: 250 },
  { entry: "remote", graceMs: 5_000 },
];

describe.each(replyWindows)(
  "$entry final check after recording loss",
  ({ entry, graceMs }: ReplyWindow): void => {
    const timeoutMs: number = maxTerminalTimeoutMs;
    const replyByMs: number = timeoutMs + graceMs;

    async function resumeExitWaitAt(
      resumeAtMs: number,
      wait: TerminalObserverRpc["wait"],
    ): Promise<ScreenWaitResult> {
      vi.useFakeTimers();

      const waiting: Promise<ScreenWaitResult> = waitForTerminalEnd(
        { workspaceId: "w", sessionId: "s" },
        { wait },
        { entry, timeoutMs },
      );

      await vi.advanceTimersByTimeAsync(0);
      // Let the timer expire while the event loop cannot resume the pending read.
      vi.advanceTimersByTime(resumeAtMs);

      return waiting;
    }

    test("accepts an end just before the original reply deadline", async (): Promise<void> => {
      const ended: ScreenWaitResult = { reason: "ended", exitCode: 0, explicit: false };

      const wait: Mock<TerminalObserverRpc["wait"]> = vi
        .fn<TerminalObserverRpc["wait"]>()
        .mockRejectedValueOnce(new AppError("recording_unavailable", "Recorder stopped"))
        .mockResolvedValue(ended);

      await expect(resumeExitWaitAt(replyByMs - 1, wait)).resolves.toEqual(ended);
      expect(wait).toHaveBeenCalledTimes(2);
    });

    test("skips the check when the event loop resumes too late", async (): Promise<void> => {
      const wait: Mock<TerminalObserverRpc["wait"]> = vi
        .fn<TerminalObserverRpc["wait"]>()
        .mockRejectedValue(new AppError("recording_unavailable", "Recorder stopped"));

      await expect(resumeExitWaitAt(replyByMs + 1, wait)).rejects.toMatchObject({
        code: "timeout",
      });

      expect(wait).toHaveBeenCalledTimes(1);
    });

    test("aborts an unanswered check at the original deadline", async (): Promise<void> => {
      let abortedAtMs: number | undefined;

      // Node's native AbortSignal.timeout uses a clock outside Vitest's fake timers.
      vi.spyOn(AbortSignal, "timeout").mockImplementation((delay: number): AbortSignal => {
        const controller: AbortController = new AbortController();

        setTimeout((): void => controller.abort(), delay);

        return controller.signal;
      });

      const wait: Mock<TerminalObserverRpc["wait"]> = vi
        .fn<TerminalObserverRpc["wait"]>()
        .mockRejectedValueOnce(new AppError("recording_unavailable", "Recorder stopped"))
        .mockImplementation(
          (_params: RpcParams<"sessions.wait">, signal: AbortSignal): Promise<never> =>
            new Promise<never>(
              (_resolve: (value: never) => void, reject: (reason: unknown) => void): void => {
                signal.addEventListener("abort", (): void => {
                  abortedAtMs = performance.now();
                  reject(signal.reason);
                });
              },
            ),
        );

      const remainingMs: number = graceMs / 2;
      const waiting: Promise<ScreenWaitResult> = resumeExitWaitAt(replyByMs - remainingMs, wait);
      const rejection: Promise<void> = expect(waiting).rejects.toMatchObject({ code: "timeout" });

      await vi.advanceTimersByTimeAsync(remainingMs - 1);
      expect(wait).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      await rejection;
      expect(abortedAtMs).toBe(replyByMs);
    });

    test("rejects a late reply even before the abort callback runs", async (): Promise<void> => {
      const wait: Mock<TerminalObserverRpc["wait"]> = vi
        .fn<TerminalObserverRpc["wait"]>()
        .mockRejectedValueOnce(new AppError("recording_unavailable", "Recorder stopped"))
        .mockImplementation(async (): Promise<ScreenWaitResult> => {
          vi.advanceTimersByTime(graceMs + 1);

          return { reason: "ended", exitCode: 0, explicit: false };
        });

      await expect(resumeExitWaitAt(timeoutMs, wait)).rejects.toMatchObject({ code: "timeout" });
      expect(wait).toHaveBeenCalledTimes(2);
    });
  },
);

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
          vi.advanceTimersByTime(1000);

          return { reason: "full", ...snapshot };
        },
        send: unexpected,
        wait: unexpected,
      },
      { entry: "remote" },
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
      { entry: "remote" },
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

  const timing: { entry: Transport; timeoutMs: number } = { entry: "remote", timeoutMs: 1_000 };

  expect(
    (await waitForText(async () => screen(1, lines), change, "helloworld", timing)).reason,
  ).toBe("matched");

  expect(change).not.toHaveBeenCalled();
  lines[1]!.wrapped = false;

  expect(
    (await waitForText(async () => screen(1, lines), change, "helloworld", timing)).reason,
  ).toBe("reset");

  expect(
    (await waitForText(async () => screen(1, lines), change, "hello\nworld", timing)).reason,
  ).toBe("matched");
});

test("contains rechecks each returned screen and spends one total timeout budget", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const totalWaitMs: number = 15_000;
  const calls: unknown[] = [];

  const pending = waitForText(
    async () => screen(1),
    async (after: TerminalPosition, timeoutMs: number): Promise<ScreenWaitResult> => {
      calls.push({ after, timeoutMs });
      const replyAt: number = calls.length === 1 ? maxTerminalTimeoutMs : totalWaitMs;

      vi.advanceTimersByTime(replyAt - performance.now());

      return { reason: "timeout", snapshot: screen(calls.length + 1) };
    },
    "missing",
    { entry: "remote", timeoutMs: totalWaitMs },
  );

  await vi.advanceTimersByTimeAsync(200);
  const result = await pending;

  expect(result).toEqual({ reason: "timeout", snapshot: screen(3) });

  expect(calls).toEqual([
    { after: screen(1).position, timeoutMs: 10000 },
    { after: screen(2).position, timeoutMs: 5000 },
  ]);
});

test("contains spaces polls from the successful retry of each read", async (): Promise<void> => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const intervalMs: number = 200;
  const snapshotTimes: number[] = [];
  const changeTimes: number[] = [];
  const timeoutMs: number = 5 * intervalMs;

  const pending: ReturnType<typeof waitForText> = waitForText(
    async (): Promise<TerminalScreen> => {
      snapshotTimes.push(Date.now());
      if (snapshotTimes.length === 1) {
        throw new AppError("timeout", "Snapshot timed out");
      }

      return screen(1);
    },
    async (): Promise<ScreenWaitResult> => {
      changeTimes.push(Date.now());
      if (changeTimes.length === 1) {
        throw new AppError("timeout", "Change timed out");
      }

      if (changeTimes.length === 2) {
        return { reason: "changed", snapshot: screen(2) };
      }

      return { reason: "ended", exitCode: 0, explicit: false };
    },
    "missing",
    { entry: "remote", timeoutMs },
  );

  await vi.advanceTimersByTimeAsync(timeoutMs);
  expect(await pending).toMatchObject({ reason: "ended" });
  expect(snapshotTimes).toEqual([0, intervalMs]);
  expect(changeTimes).toEqual([2 * intervalMs, 3 * intervalMs, 4 * intervalMs]);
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
    { entry: "remote", timeoutMs: 5000 },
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

test("state retries a timed-out read from the same cursor within the original budget", async (): Promise<void> => {
  vi.useFakeTimers();
  vi.setSystemTime(0);

  const cursor: TerminalPosition = screen(1).position;
  const timeoutMs: number = maxTerminalTimeoutMs;
  const elapsedMs: number = timeoutMs / 2;
  const ended: ScreenWaitResult = { reason: "ended", exitCode: 0, explicit: false };
  let reads: number = 0;

  const result: ScreenWaitResult = await waitForProgramState(
    async (after: TerminalPosition | undefined, segmentMs: number): Promise<ScreenWaitResult> => {
      expect(after).toEqual(cursor);
      reads++;
      if (reads === 1) {
        vi.advanceTimersByTime(elapsedMs);
        throw new AppError("timeout", "Device request timed out");
      }

      expect(segmentMs).toBe(timeoutMs - elapsedMs);

      return ended;
    },
    cursor,
    { entry: "remote", timeoutMs },
  );

  expect(result).toEqual(ended);
});

test.each([{ finalDelayMs: 0 }, { finalDelayMs: 5_000 }])(
  "state waits keep the timeout cursor and accept the final screen after $finalDelayMs ms of delay",
  async ({ finalDelayMs }: { finalDelayMs: number }): Promise<void> => {
    vi.useFakeTimers();

    const calls: { after?: TerminalPosition; timeoutMs: number }[] = [];
    const first: TerminalScreen = screen(20);
    const last: TerminalScreen = screen(40);

    const reply: ScreenWaitResult = await waitForProgramState(
      async (after: TerminalPosition | undefined, timeoutMs: number): Promise<ScreenWaitResult> => {
        calls.push({ after, timeoutMs });
        vi.advanceTimersByTime(timeoutMs);
        if (!after) {
          return { reason: "timeout", snapshot: first };
        }

        vi.advanceTimersByTime(finalDelayMs);

        return { reason: "timeout", snapshot: last };
      },
      undefined,
      { entry: "remote", timeoutMs: 15_000 },
    );

    expect(reply).toEqual({ reason: "timeout", snapshot: last });

    expect(calls).toEqual([
      { after: undefined, timeoutMs: 10_000 },
      { after: first.position, timeoutMs: 5_000 },
    ]);
  },
);

test.each(["gap", "reset"] as const)(
  "state %s is returned without skipping history",
  async (reason) => {
    const reply: ScreenWaitResult =
      reason === "gap"
        ? { reason, snapshot: screen(20), retainedAfter: { epoch: "e", seq: 10 } }
        : { reason, snapshot: screen(20) };

    const wait = vi.fn(async () => reply);

    expect(
      await waitForProgramState(
        wait,
        { epoch: "e", seq: 1 },
        { entry: "remote", timeoutMs: 30000 },
      ),
    ).toBe(reply);

    expect(wait).toHaveBeenCalledTimes(1);
  },
);
