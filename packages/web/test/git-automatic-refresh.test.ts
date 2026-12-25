import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { BrowserWatchTarget } from "@kiteline/shared/protocol";
import { GitAutomaticRefresh, GitReadRefresh } from "../src/git/automatic-refresh";
import { createReadControllerFixture } from "./support/read-controller";

const minimumAutomaticInterval = 1_000;

const watchedRepository: BrowserWatchTarget = {
  deviceId: "device",
  workspaceId: "workspace",
  repoId: "application",
};

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("automatic refresh after a short read starts one second after that read finishes", () => {
  const readDuration = 200;
  const beforeMinimumInterval = minimumAutomaticInterval - 1;
  const remainingInterval = minimumAutomaticInterval - beforeMinimumInterval;
  const invalidate = vi.fn();
  const refresh = new GitAutomaticRefresh(invalidate);
  const finishRead = refresh.readStarted();

  vi.advanceTimersByTime(readDuration);
  finishRead();
  refresh.request();
  vi.advanceTimersByTime(beforeMinimumInterval);
  expect(invalidate).not.toHaveBeenCalled();
  vi.advanceTimersByTime(remainingInterval);
  expect(invalidate).toHaveBeenCalledOnce();
});

test("fractional remaining time does not start automatic refresh before its deadline", () => {
  const wholeMillisecondDelay = 250;
  const fractionalMillisecondDelay = 0.25;
  const automaticRequestDelay = wholeMillisecondDelay + fractionalMillisecondDelay;
  const timerResolution = 1;
  const beforeDeadline = minimumAutomaticInterval - fractionalMillisecondDelay;
  const startedAt: number[] = [];
  const refresh = new GitAutomaticRefresh(() => startedAt.push(performance.now()));
  const finishRead = refresh.readStarted();

  finishRead();
  vi.advanceTimersByTime(automaticRequestDelay);
  refresh.request();
  vi.advanceTimersByTime(beforeDeadline - automaticRequestDelay);
  expect(startedAt).toEqual([]);
  vi.advanceTimersByTime(fractionalMillisecondDelay + timerResolution);
  expect(startedAt).toHaveLength(1);
  expect(startedAt[0]).toBeGreaterThanOrEqual(minimumAutomaticInterval);
});

test("slow reads wait their own duration after finishing and automatic requests coalesce", () => {
  const slowReadDuration = 2_500;
  const beforeReadDuration = slowReadDuration - 1;
  const remainingInterval = slowReadDuration - beforeReadDuration;
  const invalidate = vi.fn();
  const refresh = new GitAutomaticRefresh(invalidate);
  const finishRead = refresh.readStarted();

  vi.advanceTimersByTime(slowReadDuration);
  finishRead();
  refresh.request();
  refresh.request();
  vi.advanceTimersByTime(beforeReadDuration);
  expect(invalidate).not.toHaveBeenCalled();
  vi.advanceTimersByTime(remainingInterval);
  expect(invalidate).toHaveBeenCalledOnce();
});

test("automatic changes arriving during a read wait until its finish and minimum interval", () => {
  const readDuration = 500;
  const invalidate = vi.fn();
  const refresh = new GitAutomaticRefresh(invalidate);
  const finishRead = refresh.readStarted();

  refresh.request();
  vi.advanceTimersByTime(readDuration);
  expect(invalidate).not.toHaveBeenCalled();
  finishRead();
  vi.advanceTimersByTime(minimumAutomaticInterval);
  expect(invalidate).toHaveBeenCalledOnce();
});

test("an immediate read consumes a scheduled automatic refresh without delaying its own start", () => {
  const manualRefreshDelay = 200;
  const immediateReadDuration = 100;
  const observationDuration = minimumAutomaticInterval * 2;
  const invalidate = vi.fn();
  const refresh = new GitAutomaticRefresh(invalidate);
  const finishInitialRead = refresh.readStarted();

  finishInitialRead();
  refresh.request();
  vi.advanceTimersByTime(manualRefreshDelay);
  const finishImmediateRead = refresh.readStarted();

  vi.advanceTimersByTime(immediateReadDuration);
  finishImmediateRead();
  vi.advanceTimersByTime(observationDuration);
  expect(invalidate).not.toHaveBeenCalled();
});

test("an older cancelled read finishing cannot overwrite the timing of its replacement", () => {
  const cancelledReadDuration = minimumAutomaticInterval * 2;
  const replacementReadDuration = 100;
  const invalidate = vi.fn();
  const refresh = new GitAutomaticRefresh(invalidate);
  const finishCancelledRead = refresh.readStarted();

  vi.advanceTimersByTime(cancelledReadDuration);
  const finishReplacementRead = refresh.readStarted();

  vi.advanceTimersByTime(replacementReadDuration);
  finishReplacementRead();
  finishCancelledRead();
  refresh.request();
  vi.advanceTimersByTime(minimumAutomaticInterval);
  expect(invalidate).toHaveBeenCalledOnce();
});

test("disabling a consumer cancels its scheduled automatic refresh", () => {
  const observationDuration = minimumAutomaticInterval * 2;
  const invalidate = vi.fn();
  const refresh = new GitAutomaticRefresh(invalidate);
  const finishRead = refresh.readStarted();

  finishRead();
  refresh.request();
  refresh.cancelPending();
  vi.advanceTimersByTime(observationDuration);
  expect(invalidate).not.toHaveBeenCalled();
});

test("shared Git wiring listens for changes and cancels a pending debounce when its reader is cancelled", async () => {
  vi.stubGlobal("window", new EventTarget());

  const refresh = new GitReadRefresh(watchedRepository);
  const page = createReadControllerFixture();
  const controller = page.controller;

  const read = vi.fn(async () => {
    const finish = refresh.readStarted();

    finish();
  });

  const handle = controller.register({ enabled: true, read, cancelled: refresh.cancelled });
  const detach = refresh.attach(handle);

  try {
    await handle.idle();

    window.dispatchEvent(
      new CustomEvent("kiteline:event", {
        detail: { type: "workspace.changed", deviceId: "device", workspaceId: "workspace" },
      }),
    );

    handle.cancel();
    await vi.advanceTimersByTimeAsync(minimumAutomaticInterval);
    expect(read).toHaveBeenCalledOnce();

    window.dispatchEvent(
      new CustomEvent("kiteline:event", {
        detail: { type: "workspace.changed", deviceId: "device", workspaceId: "workspace" },
      }),
    );

    await vi.advanceTimersByTimeAsync(minimumAutomaticInterval);
    await handle.idle();
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    detach();
    handle.detach();
  }
});

test.each(["recovery", "write completion"] as const)(
  "shared Git wiring starts %s inside the automatic minimum interval and consumes the waiting refresh",
  async (trigger) => {
    vi.stubGlobal("window", new EventTarget());
    const page = createReadControllerFixture();

    const refresh = new GitReadRefresh(watchedRepository);
    const startedAt: number[] = [];

    const handle = page.register({
      enabled: true,
      cancelled: refresh.cancelled,
      foreground: refresh.request,
      read: async () => {
        const finish = refresh.readStarted();

        startedAt.push(performance.now());
        finish();
      },
    });

    const detach = refresh.attach(handle);

    try {
      await handle.idle();
      refresh.request();
      const immediateDelay = minimumAutomaticInterval / 4;

      await vi.advanceTimersByTimeAsync(immediateDelay);
      expect(startedAt).toEqual([0]);
      if (trigger === "recovery") {
        page.recover();
      } else {
        await handle.beginWrite()();
      }

      await handle.idle();
      expect(startedAt).toEqual([0, immediateDelay]);
      await vi.advanceTimersByTimeAsync(minimumAutomaticInterval);
      expect(startedAt).toEqual([0, immediateDelay]);
    } finally {
      detach();
      page.dispose();
    }
  },
);
