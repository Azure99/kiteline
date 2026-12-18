import { afterEach, expect, test, vi } from "vitest";
import { ApiError } from "@kiteline/shared/protocol/client";
import { requestOnRecovery } from "../src/lib/recovery-request";
import { deferred } from "./connection-transport";

afterEach(() => vi.unstubAllGlobals());

test("recovery aborts a one-shot request and releases its late reservation without replaying it", async () => {
  const events = new EventTarget();

  vi.stubGlobal("window", events);
  const reservation = deferred<string>();
  const released = deferred<string>();
  const signals: AbortSignal[] = [];

  const request = requestOnRecovery({
    request: (signal): Promise<string> => {
      signals.push(signal);

      return reservation.promise;
    },
    releaseLate: (channel): void => released.resolve(channel),
  });

  const failed = expect(request).rejects.toMatchObject({ category: "connection" });

  events.dispatchEvent(new Event("kiteline:connected"));
  await failed;
  expect(signals[0]!.aborted).toBe(true);
  reservation.resolve("late terminal channel");
  await expect(released.promise).resolves.toBe("late terminal channel");
  events.dispatchEvent(new Event("kiteline:connected"));
  expect(signals).toHaveLength(1);
});

test("caller cancellation aborts the request and returns late resources through the same release", async () => {
  vi.stubGlobal("window", new EventTarget());
  const caller = new AbortController();
  const reservation = deferred<string>();
  const released = deferred<string>();
  const signals: AbortSignal[] = [];
  const reason = new Error("The dialog was closed");

  const request = requestOnRecovery({
    signal: caller.signal,
    request: (signal): Promise<string> => {
      signals.push(signal);

      return reservation.promise;
    },
    releaseLate: (value): void => released.resolve(value),
  });

  const failed = expect(request).rejects.toBe(reason);

  caller.abort(reason);
  await failed;
  expect(signals[0]!.aborted).toBe(true);
  reservation.resolve("late reservation");
  await expect(released.promise).resolves.toBe("late reservation");
});

test.each(["io_error", "offline", "version_mismatch", "busy", "not_found"])(
  "a one-shot command receives its original %s failure without resident-read filtering",
  async (code) => {
    vi.stubGlobal("window", new EventTarget());
    const failure = new ApiError(code, "The command failed");

    if (code === "io_error") {
      failure.category = "connection";
    }

    await expect(
      requestOnRecovery({
        request: async (): Promise<void> => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
  },
);

test("a completed one-shot request is not aborted by a later connection recovery", async () => {
  const events = new EventTarget();

  vi.stubGlobal("window", events);
  const signals: AbortSignal[] = [];
  const releaseLate = vi.fn();

  await expect(
    requestOnRecovery({
      request: async (signal): Promise<string> => {
        signals.push(signal);

        return "current task definition";
      },
      releaseLate,
    }),
  ).resolves.toBe("current task definition");

  events.dispatchEvent(new Event("kiteline:connected"));
  expect(signals[0]!.aborted).toBe(false);
  expect(releaseLate).not.toHaveBeenCalled();
});

test("an already cancelled command does not issue its request", async () => {
  vi.stubGlobal("window", new EventTarget());
  const caller = new AbortController();
  const reason = new Error("The command was already cancelled");

  caller.abort(reason);
  const request = vi.fn(async (): Promise<string> => "unexpected result");

  await expect(requestOnRecovery({ signal: caller.signal, request })).rejects.toBe(reason);
  expect(request).not.toHaveBeenCalled();
});
