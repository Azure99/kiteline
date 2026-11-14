import { afterEach, expect, test, vi } from "vitest";
import {
  maxTerminalTimeoutMs,
  type ScreenWaitResult,
  type TerminalScreen,
} from "@kiteline/shared/protocol";
import {
  observeTerminalCommand,
  waitForProgramState,
  waitForText,
} from "../src/terminal-observe.js";
import { parse } from "../src/options.js";
import { terminalScreen } from "./support/terminal-screen.js";

function screen(seq: number, lines: TerminalScreen["screen"] = []): TerminalScreen {
  return terminalScreen(seq, { screen: lines });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test.each(["matched", "timeout"] as const)(
  "contains %s returns its initial screen without the snapshot reply reason",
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
    if (plan.command !== "terminal wait") throw new Error("Expected a terminal wait plan");
    const unexpected = async (): Promise<never> => {
      throw new Error("The initial snapshot must settle this wait without another request");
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
