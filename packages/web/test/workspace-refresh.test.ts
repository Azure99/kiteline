import { createReadControllerFixture } from "./support/read-controller";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { limits } from "@kiteline/shared/protocol";
import { defaultRefreshInterval, watchWorkspaceChanges } from "../src/lib/workspace-refresh";
import { type ReadHandle, type ReadOptions } from "../src/lib/read-controller";

const stops: (() => void)[] = [];

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
});

afterEach(() => {
  for (const stop of stops.splice(0)) {
    stop();
  }

  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function fixture(): {
  start(invalidate: () => void, options?: { debounce?: number; interval?: number }): () => void;
  reader<T>(read: Pick<ReadOptions<T>, "read" | "receive">): ReadHandle;
  change(deviceId?: string, workspaceId?: string): void;
} {
  const browser = new EventTarget();

  vi.stubGlobal("window", browser);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));

  return {
    start(invalidate: () => void, options: { debounce?: number; interval?: number } = {}) {
      const stop = watchWorkspaceChanges({
        deviceId: "device",
        workspaceId: "workspace",
        invalidate,
        ...options,
      });

      stops.push(stop);

      return stop;
    },
    reader<T>(read: Pick<ReadOptions<T>, "read" | "receive">): ReadHandle {
      const page = createReadControllerFixture();
      const onVisibility = (): void => page.setVisible(!document.hidden);

      document.addEventListener("visibilitychange", onVisibility);
      stops.push(() => document.removeEventListener("visibilitychange", onVisibility));
      const controller = page.controller;
      const handle = controller.register({ enabled: true, ...read });

      stops.push(() => handle.detach());

      return handle;
    },
    change(deviceId = "device", workspaceId = "workspace") {
      browser.dispatchEvent(
        new CustomEvent("kiteline:event", {
          detail: { type: "workspace.changed", deviceId, workspaceId },
        }),
      );
    },
  };
}

test("only matching changes and the interval notify after debounce, without an initial read", async () => {
  const page = fixture();
  const notified = vi.fn();

  page.start(notified, { debounce: 10, interval: 100 });
  page.change("other-device");
  page.change("device", "other-workspace");
  await vi.advanceTimersByTimeAsync(10);
  expect(notified).not.toHaveBeenCalled();
  page.change();
  page.change();
  await vi.advanceTimersByTimeAsync(9);
  expect(notified).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(notified).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(90);
  expect(notified).toHaveBeenCalledTimes(2);
});

test("unsubscribing removes event, pending debounce and periodic notifications", async () => {
  const page = fixture();
  const notified = vi.fn();
  const stop = page.start(notified);

  page.change();
  stop();
  page.change();
  await vi.advanceTimersByTimeAsync(2 * defaultRefreshInterval);
  expect(notified).not.toHaveBeenCalled();
});

test("the product controller and workspace notifier read once after becoming visible", async () => {
  const page = fixture();
  let reads = 0;

  const handle = page.reader({
    read: async () => {
      reads++;
    },
  });

  page.start(handle.queueRefresh);
  await handle.idle();
  Object.assign(document, { hidden: true });
  document.dispatchEvent(new Event("visibilitychange"));
  page.change();
  await vi.advanceTimersByTimeAsync(limits.watchDebounce);
  expect(reads).toBe(1);
  Object.assign(document, { hidden: false });
  document.dispatchEvent(new Event("visibilitychange"));
  await handle.idle();
  await vi.advanceTimersByTimeAsync(limits.watchDebounce);
  await handle.idle();
  expect(reads).toBe(2);
});

test("changes during a current read coalesce in the controller and refresh the published result", async () => {
  const page = fixture();
  let release!: () => void;

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  let reads = 0;
  const values: number[] = [];

  const handle = page.reader({
    read: async () => {
      const value = ++reads;

      if (value === 1) {
        await held;
      }

      return value;
    },
    receive: (value: number) => {
      values.push(value);
    },
  });

  page.start(handle.queueRefresh);
  page.change();
  page.change();
  await vi.advanceTimersByTimeAsync(limits.watchDebounce);
  page.change();
  await vi.advanceTimersByTimeAsync(limits.watchDebounce);
  expect(reads).toBe(1);
  release();
  await handle.idle();
  expect(reads).toBe(2);
  expect(values).toEqual([1, 2]);
});
