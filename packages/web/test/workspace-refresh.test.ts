import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { limits } from "@kiteline/shared/protocol";
import { useWorkspaceRefresh } from "../src/lib/use-workspace-refresh";

const hooks = vi.hoisted(() => ({ useEffect: vi.fn() }));
// These mocked hooks cover scheduling, not React rerenders or effect lifecycles.
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: (callback: () => void) => callback,
  useEffect: hooks.useEffect,
  useRef: (current: unknown) => ({ current }),
}));

const unmounts: (() => void)[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({
    toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
});

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  const browser = new EventTarget();
  vi.stubGlobal("window", browser);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
  return {
    useRefresh(refresh: (signal: AbortSignal) => unknown, active = true) {
      const manual = useWorkspaceRefresh("device", "workspace", active, refresh);
      let cleanup = hooks.useEffect.mock.lastCall![0]() as (() => void) | undefined;
      const stop = () => {
        cleanup?.();
        cleanup = undefined;
      };
      unmounts.push(stop);
      return { manual, stop };
    },
    change() {
      browser.dispatchEvent(
        new CustomEvent("kiteline:event", {
          detail: { type: "workspace.changed", workspaceId: "workspace", deviceId: "device" },
        }),
      );
    },
  };
}

test.each([false, true])(
  "a change during a manual read causes one follow-up (still reading at event expiry: %s)",
  async (readingAtExpiry) => {
    const page = fixture();
    const held = deferred();
    const values: string[] = [];
    let value = "old";
    const { manual } = page.useRefresh(() => {
      values.push(value);
      if (values.length === 2) return held.promise;
    });
    await vi.advanceTimersByTimeAsync(0);
    manual();
    value = "new";
    page.change();
    manual();
    await vi.advanceTimersByTimeAsync(limits.watchDebounce - 1);
    expect(values).toEqual(["old", "old"]);
    if (readingAtExpiry) {
      await vi.advanceTimersByTimeAsync(1);
      expect(values).toEqual(["old", "old"]);
      await vi.advanceTimersByTimeAsync(limits.watchDebounce / 2);
      expect(values).toEqual(["old", "old"]);
    }
    held.resolve();
    await Promise.resolve();
    expect(values).toEqual(["old", "old"]);
    if (readingAtExpiry) {
      await vi.advanceTimersByTimeAsync(limits.watchDebounce - 1);
      expect(values).toEqual(["old", "old"]);
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(values).toEqual(["old", "old", "new"]);
    await vi.advanceTimersByTimeAsync(limits.watchDebounce);
    expect(values).toHaveLength(3);
  },
);

test("an earlier change still refreshes after manual continuation completes an old scan", async () => {
  const page = fixture();
  const results: string[][] = [];
  let continuation = false;
  let repositoryCreated = false;
  const { manual } = page.useRefresh(() => {
    const repos = continuation || !repositoryCreated ? [] : ["new-repo"];
    results.push(repos);
    continuation = !continuation && !repositoryCreated;
  });
  await vi.advanceTimersByTimeAsync(0);
  repositoryCreated = true;
  page.change();
  await vi.advanceTimersByTimeAsync(limits.watchDebounce - 1);
  manual();
  await Promise.resolve();
  expect(results).toEqual([[], []]);
  await vi.advanceTimersByTimeAsync(1);
  expect(results).toEqual([[], [], ["new-repo"]]);
});

test("an earlier change that expires during a manual read remains pending", async () => {
  const page = fixture();
  const held = deferred();
  const refresh = vi.fn((): void | Promise<void> => {
    if (refresh.mock.calls.length === 2) return held.promise;
  });
  const { manual } = page.useRefresh(refresh);
  await vi.advanceTimersByTimeAsync(0);
  page.change();
  await vi.advanceTimersByTimeAsync(limits.watchDebounce - 1);
  manual();
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(limits.watchDebounce / 2);
  expect(refresh).toHaveBeenCalledTimes(2);
  held.resolve();
  await Promise.resolve();
  expect(refresh).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(limits.watchDebounce - 1);
  expect(refresh).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(limits.watchDebounce);
  expect(refresh).toHaveBeenCalledTimes(3);
});

test("manual requests while busy do not add another read", async () => {
  const page = fixture();
  const held = deferred();
  const refresh = vi.fn(() => held.promise);
  const { manual } = page.useRefresh(refresh);
  manual();
  await vi.advanceTimersByTimeAsync(limits.watchDebounce - 1);
  manual();
  held.resolve();
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(2 * limits.watchDebounce);
  expect(refresh).toHaveBeenCalledOnce();
});

test("cleanup aborts a manual read and discards its pending event and manual entry", async () => {
  const page = fixture();
  const held = deferred();
  const signals: AbortSignal[] = [];
  const { manual, stop } = page.useRefresh((signal) => {
    signals.push(signal);
    if (signals.length === 2) return held.promise;
  });
  await vi.advanceTimersByTimeAsync(0);
  manual();
  page.change();
  await vi.advanceTimersByTimeAsync(limits.watchDebounce);
  stop();
  expect(signals[1]?.aborted).toBe(true);
  manual();
  held.resolve();
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(15_000 + limits.watchDebounce);
  expect(signals).toHaveLength(2);
});

test("an inactive lifecycle ignores manual requests", async () => {
  const page = fixture();
  const refresh = vi.fn();
  const { manual } = page.useRefresh(refresh, false);
  manual();
  page.change();
  await vi.advanceTimersByTimeAsync(15_000 + limits.watchDebounce);
  expect(refresh).not.toHaveBeenCalled();
});

test("consumers that ignore the manual entry retain the original event delay", async () => {
  const page = fixture();
  const refresh = vi.fn();
  page.useRefresh(refresh);
  await vi.advanceTimersByTimeAsync(0);
  page.change();
  await vi.advanceTimersByTimeAsync(limits.watchDebounce - 1);
  expect(refresh).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledTimes(2);
});
