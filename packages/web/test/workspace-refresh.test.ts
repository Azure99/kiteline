import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { limits } from "@kiteline/shared/protocol";
import { defaultRefreshInterval, startWorkspaceRefresh } from "../src/lib/workspace-refresh";

const stops: (() => void)[] = [];

beforeEach(() => {
  vi.restoreAllMocks();
  vi.useFakeTimers({
    toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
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
    start(refresh: (signal: AbortSignal) => unknown) {
      const scheduler = startWorkspaceRefresh({
        deviceId: "device",
        workspaceId: "workspace",
        run: refresh,
      });
      stops.push(scheduler.stop);
      return scheduler;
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
    const { manual } = page.start(() => {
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

test("manual execution does not consume an already scheduled event timer", async () => {
  const page = fixture();
  const refresh = vi.fn();
  const { manual } = page.start(refresh);
  await vi.advanceTimersByTimeAsync(0);
  page.change();
  await vi.advanceTimersByTimeAsync(limits.watchDebounce - 1);
  manual();
  await Promise.resolve();
  expect(refresh).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledTimes(3);
});

test("an earlier change that expires during a manual read remains pending", async () => {
  const page = fixture();
  const held = deferred();
  const refresh = vi.fn((): void | Promise<void> => {
    if (refresh.mock.calls.length === 2) return held.promise;
  });
  const { manual } = page.start(refresh);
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
  const { manual } = page.start(refresh);
  manual();
  await vi.advanceTimersByTimeAsync(limits.watchDebounce - 1);
  manual();
  held.resolve();
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(2 * limits.watchDebounce);
  expect(refresh).toHaveBeenCalledOnce();
});

test("stop aborts a manual read and discards its pending event and manual entry", async () => {
  const page = fixture();
  const held = deferred();
  const signals: AbortSignal[] = [];
  const { manual, stop } = page.start((signal) => {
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
  await vi.advanceTimersByTimeAsync(defaultRefreshInterval + limits.watchDebounce);
  expect(signals).toHaveLength(2);
});

test("stop disables manual requests and all event sources", async () => {
  const page = fixture();
  const refresh = vi.fn();
  const { manual, stop } = page.start(refresh);
  await vi.advanceTimersByTimeAsync(0);
  stop();
  manual();
  page.change();
  window.dispatchEvent(new Event("kiteline:connected"));
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(defaultRefreshInterval + limits.watchDebounce);
  expect(refresh).toHaveBeenCalledOnce();
});

test("consumers that ignore the manual entry retain the original event delay", async () => {
  const page = fixture();
  const refresh = vi.fn();
  page.start(refresh);
  await vi.advanceTimersByTimeAsync(0);
  page.change();
  await vi.advanceTimersByTimeAsync(limits.watchDebounce - 1);
  expect(refresh).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledTimes(2);
});

test("hidden pages discard changes and reconnects, then refresh once after becoming visible", async () => {
  const page = fixture();
  const refresh = vi.fn();
  const { manual } = page.start(refresh);
  await vi.advanceTimersByTimeAsync(0);
  Object.assign(document, { hidden: true });
  document.dispatchEvent(new Event("visibilitychange"));
  page.change();
  window.dispatchEvent(new Event("kiteline:connected"));
  manual();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(refresh).toHaveBeenCalledOnce();
  Object.assign(document, { hidden: false });
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(limits.watchDebounce - 1);
  expect(refresh).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledTimes(2);
});

test.each([false, true])(
  "a refresh error is logged and permits another run (asynchronous: %s)",
  async (asynchronous) => {
    const page = fixture();
    const error = new Error("Refresh failed");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const refresh = vi.fn((): void | Promise<void> => {
      if (refresh.mock.calls.length > 1) return;
      if (asynchronous) return Promise.reject(error);
      throw error;
    });
    const { manual } = page.start(refresh);
    await vi.advanceTimersByTimeAsync(0);
    expect(logged).toHaveBeenCalledExactlyOnceWith("Workspace refresh failed", error);
    manual();
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(2);
  },
);

test("only matching workspace events refresh, while reconnect and interval refresh independently", async () => {
  fixture();
  const refresh = vi.fn();
  const scheduler = startWorkspaceRefresh({
    deviceId: "device",
    workspaceId: "workspace",
    run: refresh,
    debounce: 10,
    interval: 100,
  });
  stops.push(scheduler.stop);
  await vi.advanceTimersByTimeAsync(0);
  for (const detail of [
    { type: "workspace.changed", deviceId: "other-device", workspaceId: "workspace" },
    { type: "workspace.changed", deviceId: "device", workspaceId: "other-workspace" },
    { type: "watch.status", deviceId: "device", workspaceId: "workspace", status: "degraded" },
  ])
    window.dispatchEvent(new CustomEvent("kiteline:event", { detail }));
  await vi.advanceTimersByTimeAsync(10);
  expect(refresh).toHaveBeenCalledOnce();
  window.dispatchEvent(new Event("kiteline:connected"));
  await vi.advanceTimersByTimeAsync(10);
  expect(refresh).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(90);
  expect(refresh).toHaveBeenCalledTimes(3);
});
