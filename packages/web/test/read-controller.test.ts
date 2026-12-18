import { createReadControllerFixture, type ReadControllerFixture } from "./support/read-controller";
import { afterEach, expect, test, vi } from "vitest";
import { ApiError } from "@kiteline/shared/protocol/client";
import { type ReadIO, type ReadOptions, type ReadSnapshot } from "../src/lib/read-controller";
import { deferred } from "./connection-transport";

afterEach(() => {
  for (const page of fixtures.splice(0)) {
    page.dispose();
  }

  vi.useRealTimers();
});

const fixtures: ReadControllerFixture[] = [];

function fixture(
  options: { confirmConnection?(signal: AbortSignal): Promise<boolean> } = {},
): ReadControllerFixture {
  const page = createReadControllerFixture(options);

  fixtures.push(page);

  return page;
}

interface HeldRequest {
  io: ReadIO;
  result: ReturnType<typeof deferred<string>>;
}

interface HeldReader {
  requests: HeldRequest[];
  values: string[];
  options: Pick<ReadOptions<string>, "read" | "receive">;
}

function heldReader(): HeldReader {
  const requests: HeldRequest[] = [];
  const values: string[] = [];

  return {
    requests,
    values,
    options: {
      read(io): Promise<string> {
        const result = deferred<string>();

        requests.push({ io, result });

        return result.promise;
      },
      receive(value): void {
        values.push(value);
      },
    },
  };
}

test("register starts one enabled read and publishes its accepted result in the snapshot", async () => {
  const page = fixture();
  const reader = heldReader();
  const handle = page.register({ enabled: true, ...reader.options });
  const snapshots: ReadSnapshot[] = [];

  handle.subscribe(() => snapshots.push(handle.snapshot()));
  expect(handle.snapshot()).toEqual({ busy: true, valid: false });
  reader.requests[0]!.result.resolve("accepted");
  await handle.idle();
  expect(reader.values).toEqual(["accepted"]);
  expect(handle.snapshot()).toEqual({ busy: false, valid: true, error: undefined });
  expect(snapshots).toContainEqual({ busy: true, valid: true });
  expect(snapshots.at(-1)).toBe(handle.snapshot());
});

test("snapshot reads keep their HTTP initial value while event-maintained reads close the first-connection gap", async () => {
  const page = fixture();
  const retained = heldReader();
  const ordinary = heldReader();

  const handle = page.register({
    enabled: true,
    ...retained.options,
    initialConnection: "keep-completed",
  });

  const ordinaryHandle = page.register({ enabled: true, ...ordinary.options });

  page.firstConnection();
  expect(retained.requests).toHaveLength(1);
  expect(retained.requests[0]!.io.signal.aborted).toBe(false);
  expect(ordinary.requests).toHaveLength(2);
  expect(ordinary.requests[0]!.io.signal.aborted).toBe(true);
  retained.requests[0]!.result.resolve("initial discovery");
  ordinary.requests[1]!.result.resolve("content after events subscribed");
  await Promise.all([handle.idle(), ordinaryHandle.idle()]);
  expect(retained.values).toEqual(["initial discovery"]);
  expect(ordinary.values).toEqual(["content after events subscribed"]);
  page.recover();
  expect(retained.requests).toHaveLength(2);
  expect(handle.snapshot().valid).toBe(false);
  retained.requests[1]!.result.resolve("recovered discovery");
  ordinary.requests[2]!.result.resolve("recovered content");
  await Promise.all([handle.idle(), ordinaryHandle.idle()]);
});

test.each(["network", "offline", "version_mismatch"] as const)(
  "first-connection completion refills a quietly failed %s snapshot once",
  async (failure) => {
    const page = fixture({ confirmConnection: async () => false });
    const reader = heldReader();

    const handle = page.register({
      enabled: true,
      ...reader.options,
      initialConnection: "keep-completed",
    });

    page.firstConnection();
    const error = new ApiError(failure, "Device is unavailable");

    if (failure === "network") {
      error.category = "connection";
    }

    reader.requests[0]!.result.reject(error);
    await vi.waitFor(() => expect(reader.requests).toHaveLength(2));
    reader.requests[1]!.result.reject(error);
    await handle.idle();
    expect(reader.requests).toHaveLength(2);
    expect(handle.snapshot()).toEqual({ busy: false, valid: false });
  },
);

test("hidden and disabled reads wait until both visibility and their enabled input permit I/O", async () => {
  const page = fixture();
  const reader = heldReader();

  page.hide();
  const options = { enabled: false, ...reader.options };
  const handle = page.register(options);

  handle.update(options);
  await handle.refresh();
  page.recover();
  handle.update({ ...options, enabled: true });
  expect(reader.requests).toHaveLength(0);
  page.show();
  expect(reader.requests).toHaveLength(1);
  expect(reader.requests[0]!.io.recovered).toBe(true);
  handle.update(options);
  page.recover();
  page.hide();
  page.show();
  expect(reader.requests[0]!.io.signal.aborted).toBe(true);
  expect(reader.requests).toHaveLength(1);
  reader.requests[0]!.result.resolve("disabled late result");
  await handle.idle();
  expect(reader.values).toEqual([]);
});

test("refresh replaces an in-flight read and rejects its late result and progressive publication", async () => {
  const page = fixture();
  const reader = heldReader();
  const handle = page.register({ enabled: true, ...reader.options });
  const initial = reader.requests[0]!;
  const refreshing = handle.refresh();
  const replacement = reader.requests[1]!;

  expect(initial.io.signal.aborted).toBe(true);
  expect(initial.io.commit(() => reader.values.push("stale progress"))).toBe(false);
  replacement.result.resolve("new result");
  await refreshing;
  initial.result.resolve("old result");
  await initial.result.promise;
  expect(reader.values).toEqual(["new result"]);
  expect(handle.snapshot()).toMatchObject({ busy: false, valid: true });
});

test("recovery invalidates accepted data before replacing a read and rejects late success or failure", async () => {
  const page = fixture();
  const reader = heldReader();
  const handle = page.register({ enabled: true, ...reader.options });

  reader.requests[0]!.result.resolve("accepted");
  await handle.idle();
  handle.queueRefresh();
  const beforeRecovery = reader.requests[1]!;

  page.recover();
  const restored = reader.requests[2]!;

  expect(handle.snapshot()).toEqual({ busy: true, valid: false, error: undefined });
  expect(beforeRecovery.io.signal.aborted).toBe(true);
  expect(restored.io.recovered).toBe(true);
  expect(beforeRecovery.io.commit(() => reader.values.push("late partial"))).toBe(false);
  restored.result.resolve("restored");
  await handle.idle();
  beforeRecovery.result.reject(new ApiError("conflict", "Old cursor expired"));
  await beforeRecovery.result.promise.catch(() => undefined);
  expect(reader.values).toEqual(["accepted", "restored"]);
  expect(handle.snapshot().valid).toBe(true);
  expect(handle.snapshot().error).toBeUndefined();
  handle.queueRefresh();
  expect(reader.requests[3]!.io.recovered).toBe(false);
});

test("recovery while hidden records a pending read without waking the hidden view", async () => {
  const page = fixture();
  const reader = heldReader();
  const handle = page.register({ enabled: true, ...reader.options });

  reader.requests[0]!.result.resolve("accepted");
  await handle.idle();
  page.hide();
  page.recover();
  expect(reader.requests).toHaveLength(1);
  expect(handle.snapshot()).toMatchObject({ busy: false, valid: false });
  page.show();
  expect(reader.requests).toHaveLength(2);
  expect(reader.requests[1]!.io.recovered).toBe(true);
  reader.requests[1]!.result.resolve("restored");
  await handle.idle();
});

test.each(["disable", "stop", "failure"])(
  "ordinary %s does not invent a connection recovery cause",
  async (change) => {
    const page = fixture();
    const requests: ReadIO[] = [];
    let failing = false;

    const options: ReadOptions<void> = {
      enabled: true,
      read: async (io): Promise<void> => {
        requests.push(io);
        if (failing) {
          throw new ApiError("busy", "The read was rejected");
        }
      },
    };

    const handle = page.register(options);

    await handle.idle();
    if (change === "disable") {
      handle.update({ ...options, enabled: false });
      handle.update(options);
    }

    if (change === "stop") {
      handle.stop();
      await handle.refresh();
    }

    if (change === "failure") {
      failing = true;
      await handle.refresh();
      failing = false;
      await handle.refresh();
    }

    await handle.idle();
    expect(requests.length).toBeGreaterThan(1);
    expect(requests.every((io) => !io.recovered)).toBe(true);
  },
);

test("ordinary rereads and visibility pauses retain accepted data until a new result arrives", async () => {
  const page = fixture();
  const reader = heldReader();
  const handle = page.register({ enabled: true, ...reader.options });

  reader.requests[0]!.result.resolve("accepted");
  await handle.idle();
  handle.queueRefresh();
  expect(handle.snapshot()).toMatchObject({ busy: true, valid: true });
  page.hide();
  expect(reader.requests[1]!.io.signal.aborted).toBe(true);
  expect(handle.snapshot()).toMatchObject({ busy: false, valid: true });
  page.show();
  reader.requests[2]!.result.resolve("visible result");
  await handle.idle();
  expect(reader.values).toEqual(["accepted", "visible result"]);
});

test.each(["input", "resource", "disabled", "stop"])(
  "%s invalidates accepted data before another result can be published",
  async (change) => {
    const page = fixture();
    const reader = heldReader();
    const options = { enabled: true, dependencies: ["old input"], ...reader.options };
    const handle = page.register(options);

    reader.requests[0]!.result.resolve("accepted");
    await handle.idle();
    if (change === "input") {
      handle.update({ ...options, dependencies: ["new input"] });
    }

    if (change === "resource") {
      handle.update({ ...options, resource: "new resource" });
    }

    if (change === "disabled") {
      handle.update({ ...options, enabled: false });
    }

    if (change === "stop") {
      handle.stop();
    }

    expect(handle.snapshot().valid).toBe(false);
  },
);

test("equivalent options during validity notifications do not cancel or duplicate a read", async () => {
  const page = fixture();
  const reader = heldReader();
  let options = { enabled: true, dependencies: ["old input"], ...reader.options };
  const handle = page.register(options);

  handle.subscribe(() => handle.update({ ...options }));
  reader.requests[0]!.result.resolve("accepted");
  await handle.idle();
  options = { ...options, enabled: false };
  handle.update(options);
  expect(handle.snapshot()).toMatchObject({ busy: false, valid: false });
  options = { ...options, enabled: true, dependencies: ["new input"] };
  handle.update(options);
  expect(reader.requests).toHaveLength(2);
  reader.requests[1]!.result.resolve("replacement");
  await handle.idle();
  expect(reader.values).toEqual(["accepted", "replacement"]);
  expect(reader.requests[1]!.io.signal.aborted).toBe(false);
});

test("repeated invalidation while busy schedules one further complete read", async () => {
  const page = fixture();
  const reader = heldReader();
  const handle = page.register({ enabled: true, ...reader.options });

  handle.queueRefresh();
  handle.queueRefresh();
  handle.queueRefresh();
  expect(reader.requests).toHaveLength(1);
  reader.requests[0]!.result.resolve("initial");
  await reader.requests[0]!.result.promise;
  await vi.waitFor(() => expect(reader.requests).toHaveLength(2));
  reader.requests[1]!.result.resolve("refreshed");
  await handle.idle();
  expect(reader.values).toEqual(["initial", "refreshed"]);
  expect(reader.requests).toHaveLength(2);
});

test("one complete async read can progressively publish data without ending its busy state", async () => {
  const page = fixture();
  const reader = heldReader();
  const handle = page.register({ enabled: true, ...reader.options });
  const current = reader.requests[0]!;

  expect(current.io.commit(() => reader.values.push("first page"))).toBe(true);
  expect(handle.snapshot()).toEqual({ busy: true, valid: true });
  current.result.resolve("complete listing");
  await handle.idle();
  expect(reader.values).toEqual(["first page", "complete listing"]);
  expect(handle.snapshot()).toMatchObject({ busy: false, valid: true });
});

test("partial success retains a reported round error until a later whole read succeeds", async () => {
  const page = fixture();
  const reader = heldReader();
  const handle = page.register({ enabled: true, ...reader.options });
  const first = reader.requests[0]!;
  const failure = new ApiError("not_found", "One repository could not be read");

  first.io.commit(() => reader.values.push("first repository"));
  await first.io.report(failure);
  first.io.commit(() => reader.values.push("second repository"));
  first.result.resolve("partly completed round");
  await handle.idle();
  expect(handle.snapshot()).toMatchObject({ valid: true, error: failure });
  const retry = handle.refresh();
  const next = reader.requests[1]!;

  next.io.commit(() => reader.values.push("replacement first repository"));
  expect(handle.snapshot().error).toBe(failure);
  next.result.resolve("complete replacement");
  await retry;
  expect(handle.snapshot().error).toBeUndefined();
});

test("a failed reread keeps previously accepted data valid", async () => {
  const page = fixture();
  const reader = heldReader();
  const handle = page.register({ enabled: true, ...reader.options });

  reader.requests[0]!.result.resolve("accepted repository");
  await handle.idle();
  const retry = handle.refresh();
  const failure = new ApiError("busy", "Discovery was rejected");

  reader.requests[1]!.result.reject(failure);
  await retry;
  expect(reader.values).toEqual(["accepted repository"]);
  expect(handle.snapshot()).toMatchObject({ busy: false, valid: true, error: failure });
});

test("a write cancels only matching in-flight reads and permits new reads before completion", async () => {
  const page = fixture();
  const resource = {};
  const reader = heldReader();
  const other = heldReader();
  const handle = page.register({ enabled: true, resource, ...reader.options });

  page.register({ enabled: true, resource: "other resource", ...other.options });
  const initial = reader.requests[0]!;
  const finish = page.controller.beginWrite(resource);

  expect(initial.io.signal.aborted).toBe(true);
  expect(other.requests[0]!.io.signal.aborted).toBe(false);
  const refreshing = handle.refresh();
  const duringWrite = reader.requests[1]!;

  expect(duringWrite.io.signal.aborted).toBe(false);
  duringWrite.result.resolve("read during write");
  await refreshing;
  const finished = finish();

  expect(reader.requests).toHaveLength(3);
  reader.requests[2]!.result.resolve("write completed");
  await finished;
  initial.result.resolve("late before write");
  await initial.result.promise;
  expect(reader.values).toEqual(["read during write", "write completed"]);
  expect(other.requests).toHaveLength(1);
});

test("writing a settled resource preserves its accepted result and does not hold new registrations", async () => {
  const page = fixture();
  const reader = heldReader();
  const handle = page.register({ enabled: true, resource: "credentials", ...reader.options });

  reader.requests[0]!.result.resolve("accepted credentials");
  await handle.idle();
  const finish = handle.beginWrite();

  expect(handle.snapshot().valid).toBe(true);
  const mounted = heldReader();

  page.register({ enabled: true, resource: "credentials", ...mounted.options });
  expect(mounted.requests).toHaveLength(1);
  mounted.requests[0]!.result.resolve("mounted while writing");
  await mounted.requests[0]!.result.promise;
  const finished = finish();

  reader.requests[1]!.result.resolve("updated credentials");
  mounted.requests[1]!.result.resolve("updated mounted credentials");
  await finished;
});

test("a held write permits both a newly registered read and its manual refresh before finishing", async () => {
  const page = fixture();
  const resource = "files:device-alpha";
  const finish = page.controller.beginWrite(resource);
  const reader = heldReader();
  const handle = page.register({ enabled: true, resource, ...reader.options });

  expect(reader.requests).toHaveLength(1);
  reader.requests[0]!.result.resolve("mounted while writing");
  await handle.idle();
  const refreshing = handle.refresh();

  expect(reader.requests).toHaveLength(2);
  reader.requests[1]!.result.resolve("manually refreshed while writing");
  await refreshing;
  const finished = finish();

  expect(reader.requests).toHaveLength(3);
  reader.requests[2]!.result.resolve("write completed refill");
  await finished;

  expect(reader.values).toEqual([
    "mounted while writing",
    "manually refreshed while writing",
    "write completed refill",
  ]);
});

test("write completion refills current enabled readers after the original reader was detached", async () => {
  const page = fixture();
  const previous = heldReader();
  const original = page.register({ enabled: true, resource: "credentials", ...previous.options });
  const finish = original.beginWrite();

  original.detach();
  const current = heldReader();

  page.register({ enabled: true, resource: "credentials", ...current.options });
  const disabled = heldReader();

  page.register({ enabled: false, resource: "credentials", ...disabled.options });
  const finished = finish();

  expect(current.requests).toHaveLength(2);
  expect(current.requests[0]!.io.signal.aborted).toBe(true);
  expect(disabled.requests).toHaveLength(0);
  current.requests[1]!.result.resolve("current credentials");
  await finished;
  previous.requests[0]!.result.resolve("disposed credentials");
  await previous.requests[0]!.result.promise;
  expect(current.values).toEqual(["current credentials"]);
  expect(previous.values).toEqual([]);
});

test("overlapping writes each refill the resource when they finish without blocking either refill", async () => {
  const page = fixture();
  const reader = heldReader();
  const handle = page.register({ enabled: true, resource: "task definition", ...reader.options });
  const finishFirst = handle.beginWrite();
  const finishSecond = handle.beginWrite();
  const firstFinished = finishFirst();

  expect(reader.requests).toHaveLength(2);
  reader.requests[1]!.result.resolve("first write completed");
  await firstFinished;
  const secondFinished = finishSecond();

  expect(reader.requests).toHaveLength(3);
  reader.requests[2]!.result.resolve("second write completed");
  await secondFinished;
  expect(reader.values).toEqual(["first write completed", "second write completed"]);
});

test("write completion while hidden queues a refill without waking any hidden view", async () => {
  const page = fixture();
  const reader = heldReader();
  const handle = page.register({ enabled: true, ...reader.options });
  const finish = handle.beginWrite();

  page.hide();
  await finish();
  expect(reader.requests).toHaveLength(1);
  page.show();
  expect(reader.requests).toHaveLength(2);
  reader.requests[1]!.result.resolve("visible refill");
  await handle.idle();
});

test("stop survives recovery, visibility, events and a write refill until explicitly restarted", async () => {
  const page = fixture();
  const reader = heldReader();
  const options = { enabled: true, dependencies: ["original target"], ...reader.options };
  const handle = page.register(options);
  const finish = handle.beginWrite();

  handle.stop();
  const finished = finish();

  expect(reader.requests).toHaveLength(1);
  await finished;
  page.recover();
  handle.queueRefresh();
  page.hide();
  page.show();
  handle.update({ ...options });
  expect(reader.requests).toHaveLength(1);
  handle.update({ ...options, dependencies: ["new target"] });
  expect(reader.requests).toHaveLength(2);
  reader.requests[1]!.result.resolve("new target");
  await handle.idle();
});

test("a cancelled wait ends promptly and cannot publish its next polling result", async () => {
  vi.useFakeTimers();
  const page = fixture();
  const pollIntervalMs = 15_000;
  const values: string[] = [];
  const requests: ReadIO[] = [];

  const handle = page.register({
    enabled: true,
    read: async (io): Promise<string> => {
      requests.push(io);
      await io.wait(pollIntervalMs);

      return "polled result";
    },
    receive: (value) => values.push(value),
  });

  handle.stop();
  await handle.idle();
  expect(requests[0]!.signal.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(pollIntervalMs);
  expect(values).toEqual([]);
});

test("detaching rejects late publication and updating the detached handle restores its lifecycle", async () => {
  const page = fixture();
  const reader = heldReader();
  const options = { enabled: true, ...reader.options };
  const handle = page.register(options);

  handle.detach();
  page.recover();
  reader.requests[0]!.result.resolve("disposed result");
  await reader.requests[0]!.result.promise;
  expect(reader.values).toEqual([]);
  expect(reader.requests).toHaveLength(1);
  handle.update(options);
  expect(reader.requests).toHaveLength(2);
  page.recover();
  expect(reader.requests[1]!.io.signal.aborted).toBe(true);
  reader.requests[2]!.result.resolve("restored registration");
  await handle.idle();
  expect(reader.values).toEqual(["restored registration"]);
});

test("refresh after settlement does not cancel the accepted result's resources", async () => {
  const page = fixture();
  const cancelled = vi.fn();
  const reader = heldReader();
  const handle = page.register({ enabled: true, ...reader.options, cancelled });

  reader.requests[0]!.result.resolve("accepted cursor");
  await handle.idle();
  cancelled.mockClear();
  const refreshing = handle.refresh();

  expect(cancelled).not.toHaveBeenCalled();
  reader.requests[1]!.result.resolve("continued cursor");
  await refreshing;
});

test.each(["busy", "not_found", "io_error"])(
  "server %s failures stay visible on initial reads, invalidations and manual refreshes",
  async (code) => {
    const page = fixture();
    const failure = new ApiError(code, "Server rejected the read");

    const handle = page.register({
      enabled: true,
      read: async (): Promise<void> => {
        throw failure;
      },
    });

    await handle.idle();
    expect(handle.snapshot().error).toBe(failure);
    handle.dismissError(failure);
    handle.queueRefresh();
    await handle.idle();
    expect(handle.snapshot().error).toBe(failure);
    handle.dismissError(failure);
    await handle.refresh();
    expect(handle.snapshot().error).toBe(failure);
  },
);

test.each(["offline", "version_mismatch"])(
  "%s remains silent even when event health could be confirmed",
  async (code) => {
    const confirmConnection = vi.fn(async (): Promise<boolean> => true);
    const page = fixture({ confirmConnection });
    const failure = new ApiError(code, "Device unavailable");

    const handle = page.register({
      enabled: true,
      read: async (): Promise<void> => {
        throw failure;
      },
    });

    await handle.idle();
    await handle.refresh();
    expect(handle.snapshot().error).toBeUndefined();
    expect(confirmConnection).not.toHaveBeenCalled();
  },
);

test("a connection failure stays silent until health is confirmed after the failure", async () => {
  const health = deferred<boolean>();
  const confirmConnection = vi.fn(() => health.promise);
  const page = fixture({ confirmConnection });
  const failure = new ApiError("io_error", "HTTP connection failed");

  failure.category = "connection";

  const handle = page.register({
    enabled: true,
    read: async (): Promise<void> => {
      throw failure;
    },
  });

  await vi.waitFor(() => expect(confirmConnection).toHaveBeenCalledOnce());
  expect(handle.snapshot().busy).toBe(true);
  expect(handle.snapshot().error).toBeUndefined();
  health.resolve(true);
  await handle.idle();
  expect(handle.snapshot().error).toBe(failure);
});

test("a failed health confirmation never publishes a transient connection error", async () => {
  const health = deferred<boolean>();
  const page = fixture({ confirmConnection: () => health.promise });
  const failure = new ApiError("io_error", "Connection was lost");

  failure.category = "connection";

  const handle = page.register({
    enabled: true,
    read: async (): Promise<void> => {
      throw failure;
    },
  });

  const errors: unknown[] = [];

  handle.subscribe(() => errors.push(handle.snapshot().error));
  health.resolve(false);
  await handle.idle();
  expect(errors.every((error) => error === undefined)).toBe(true);
  expect(handle.snapshot().error).toBeUndefined();
});

test("a cancelled health decision cannot replace a newer accepted result", async () => {
  const health = deferred<boolean>();
  const confirmConnection = vi.fn(() => health.promise);
  const page = fixture({ confirmConnection });
  const reader = heldReader();
  const handle = page.register({ enabled: true, ...reader.options });
  const failure = new ApiError("io_error", "Old connection failed");

  failure.category = "connection";
  reader.requests[0]!.result.reject(failure);
  await vi.waitFor(() => expect(confirmConnection).toHaveBeenCalledOnce());
  const refreshing = handle.refresh();

  reader.requests[1]!.result.resolve("current result");
  await refreshing;
  health.resolve(true);
  await health.promise;
  expect(reader.values).toEqual(["current result"]);
  expect(handle.snapshot().valid).toBe(true);
  expect(handle.snapshot().error).toBeUndefined();
});

test("dismissing an old error preserves a newer failure and an in-flight accepted result", async () => {
  const page = fixture();
  const reader = heldReader();
  const handle = page.register({ enabled: true, ...reader.options });
  const firstFailure = new ApiError("busy", "First read failed");

  reader.requests[0]!.result.reject(firstFailure);
  await handle.idle();
  const retry = handle.refresh();
  const secondFailure = new ApiError("not_found", "Second read failed");

  reader.requests[1]!.result.reject(secondFailure);
  await retry;
  handle.dismissError(firstFailure);
  expect(handle.snapshot().error).toBe(secondFailure);
  const reading = handle.refresh();
  const current = reader.requests[2]!;

  current.io.commit(() => reader.values.push("accepted partial result"));
  handle.dismissError(secondFailure);
  expect(handle.snapshot()).toMatchObject({ busy: true, valid: true, error: undefined });
  expect(current.io.signal.aborted).toBe(false);
  current.result.resolve("completed result");
  await reading;
});

test.each(["input", "recovery", "stop", "dispose"])(
  "a new input submitted during %s invalidation retains its own read lifecycle",
  async (trigger) => {
    const page = fixture();
    const reader = heldReader();
    const options = { enabled: true, dependencies: ["old input"], ...reader.options };
    const handle = page.register(options);

    reader.requests[0]!.result.resolve("accepted");
    await handle.idle();
    let replaced = false;
    const received: string[] = [];

    handle.subscribe(() => {
      if (replaced || handle.snapshot().valid) {
        return;
      }

      replaced = true;

      handle.update({
        enabled: true,
        dependencies: ["subscriber input"],
        read: async (): Promise<string> => "subscriber result",
        receive: (value) => received.push(value),
      });
    });

    if (trigger === "input") {
      handle.update({ ...options, dependencies: ["intermediate input"] });
    }

    if (trigger === "recovery") {
      page.recover();
    }

    if (trigger === "stop") {
      handle.stop();
    }

    if (trigger === "dispose") {
      handle.detach();
    }

    await handle.idle();
    expect(received).toEqual(["subscriber result"]);
    expect(handle.snapshot()).toMatchObject({ busy: false, valid: true });
    handle.queueRefresh();
    await handle.idle();
    expect(received).toEqual(["subscriber result", "subscriber result"]);
  },
);

test("an accepted initial result seeds once and recovery obtains a real new result", async () => {
  const page = fixture();
  const reader = heldReader();

  const options = {
    enabled: true,
    initialResult: { value: "accepted cached records" },
    ...reader.options,
  };

  const handle = page.register(options);

  expect(reader.values).toEqual(["accepted cached records"]);
  expect(handle.snapshot()).toMatchObject({ busy: false, valid: true });
  expect(reader.requests).toHaveLength(0);
  handle.update({ ...options });
  expect(reader.values).toEqual(["accepted cached records"]);
  page.recover();
  expect(handle.snapshot()).toMatchObject({ busy: true, valid: false });
  expect(reader.requests).toHaveLength(1);
  reader.requests[0]!.result.resolve("recovered records");
  await handle.idle();
  handle.detach();
  handle.update(options);
  expect(reader.requests).toHaveLength(2);
  expect(reader.values).toEqual(["accepted cached records", "recovered records"]);
  expect(handle.snapshot().valid).toBe(false);
});

test("initially disabled input cannot later revive an old cached initial result", async () => {
  const page = fixture();
  const reader = heldReader();

  const options = {
    enabled: false,
    initialResult: { value: "previous selection records" },
    ...reader.options,
  };

  const handle = page.register(options);

  handle.update(options);
  expect(reader.values).toEqual([]);
  handle.update({ ...options, enabled: true });
  expect(reader.requests).toHaveLength(1);
  expect(handle.snapshot()).toMatchObject({ busy: true, valid: false });
  reader.requests[0]!.result.resolve("current selection records");
  await handle.idle();
  expect(reader.values).toEqual(["current selection records"]);
});

test("stopping synchronously in receive prevents the accepted result from becoming valid", async () => {
  const page = fixture();
  const reader = heldReader();

  const handle = page.register({
    enabled: true,
    read: reader.options.read,
    receive(value): void {
      reader.values.push(value);
      handle.stop();
    },
  });

  reader.requests[0]!.result.resolve("consumed result");
  await handle.idle();
  page.recover();
  page.hide();
  page.show();
  expect(reader.values).toEqual(["consumed result"]);
  expect(handle.snapshot()).toMatchObject({ busy: false, valid: false });
  expect(reader.requests).toHaveLength(1);
});

test("a completion subscriber starts its new input without the previous round erasing its error", async () => {
  const page = fixture();
  const reader = heldReader();
  const handle = page.register({ enabled: true, ...reader.options });
  const failure = new ApiError("not_found", "The replacement input was not found");
  let replaced = false;

  handle.subscribe(() => {
    const snapshot = handle.snapshot();

    if (replaced || snapshot.busy || !snapshot.valid) {
      return;
    }

    replaced = true;

    handle.update({
      enabled: true,
      dependencies: ["replacement input"],
      read: async (): Promise<void> => {
        throw failure;
      },
    });
  });

  reader.requests[0]!.result.resolve("previous result");
  await handle.idle();
  expect(reader.values).toEqual(["previous result"]);
  expect(handle.snapshot().error).toBe(failure);
  expect(handle.snapshot()).toMatchObject({ busy: false, valid: false });
});

test("changing input during a progressive commit aborts the old async continuation", async () => {
  const page = fixture();
  const reader = heldReader();
  const handle = page.register({ enabled: true, ...reader.options });
  const original = reader.requests[0]!;

  const accepted = original.io.commit(() => {
    reader.values.push("accepted old page");
    handle.update({ enabled: true, dependencies: ["new target"], ...reader.options });
  });

  expect(accepted).toBe(false);
  expect(original.io.signal.aborted).toBe(true);
  original.result.resolve("old continuation");
  reader.requests[1]!.result.resolve("new target result");
  await handle.idle();
  expect(reader.values).toEqual(["accepted old page", "new target result"]);
  expect(handle.snapshot().valid).toBe(true);
});

test("writing during a reread cancels its response and preserves previously accepted data", async () => {
  const page = fixture();
  const reader = heldReader();
  const handle = page.register({ enabled: true, ...reader.options });

  reader.requests[0]!.result.resolve("accepted before writing");
  await handle.idle();
  handle.queueRefresh();
  expect(handle.snapshot().valid).toBe(true);
  const finish = handle.beginWrite();

  expect(reader.requests[1]!.io.signal.aborted).toBe(true);
  expect(handle.snapshot().valid).toBe(true);
  const finished = finish();

  reader.requests[2]!.result.resolve("accepted after writing");
  await finished;
  expect(handle.snapshot().valid).toBe(true);
});

test.each(["current", "never loaded", "recovered", "disabled"] as const)(
  "a successful local write merges facts without upgrading a %s result",
  async (condition) => {
    const page = fixture();
    const reader = heldReader();
    const options = { enabled: true, ...reader.options };
    const handle = page.register(options);

    if (condition !== "never loaded") {
      reader.requests[0]!.result.resolve("complete table");
      await handle.idle();
      handle.queueRefresh();
    }

    const finish = handle.beginWrite();

    expect(handle.snapshot().valid).toBe(condition !== "never loaded");
    if (condition === "recovered") {
      page.recover();
    }

    if (condition === "disabled") {
      handle.update({ ...options, enabled: false });
    }

    const merge = vi.fn();

    finish.commit(merge);
    expect(merge).toHaveBeenCalledOnce();
    expect(handle.snapshot().valid).toBe(condition === "current");
    handle.detach();
    await finish();
  },
);

test("recovery revokes prerequisites before resuming a dependent registered first", async () => {
  const page = fixture();
  const dependent = heldReader();
  const source = heldReader();
  const dependentOptions = { enabled: false, ...dependent.options };
  const content = page.register(dependentOptions);
  const prerequisite = page.register({ enabled: true, ...source.options });

  prerequisite.subscribe(() => {
    content.update({ ...dependentOptions, enabled: prerequisite.snapshot().valid });
  });

  source.requests[0]!.result.resolve("first full list");
  await prerequisite.idle();
  dependent.requests[0]!.result.resolve("first detail");
  await content.idle();
  page.recover();
  expect(dependent.requests).toHaveLength(1);
  expect(content.snapshot().valid).toBe(false);
  source.requests[1]!.result.resolve("fresh full list");
  await prerequisite.idle();
  expect(dependent.requests).toHaveLength(2);
  dependent.requests[1]!.result.resolve("fresh detail");
  await content.idle();
});

test("a cancelled retry keeps its error until changed input discards the old target's failure", async () => {
  const page = fixture();
  const reader = heldReader();
  const options = { enabled: true, dependencies: ["old target"], ...reader.options };
  const handle = page.register(options);
  const failure = new ApiError("busy", "The old target could not be read");

  reader.requests[0]!.result.reject(failure);
  await handle.idle();
  const retry = handle.refresh();

  page.hide();
  await retry;
  expect(handle.snapshot().error).toBe(failure);
  expect(reader.requests[1]!.io.signal.aborted).toBe(true);
  page.show();
  expect(handle.snapshot().error).toBe(failure);
  handle.update({ ...options, dependencies: ["new target"] });
  expect(reader.requests[2]!.io.signal.aborted).toBe(true);
  expect(handle.snapshot().error).toBeUndefined();
  reader.requests[3]!.result.resolve("new target result");
  await handle.idle();
  expect(reader.values).toEqual(["new target result"]);
});

test.each(["succeeded", "quiet failure", "reported failure"] as const)(
  "first connection retains a completed snapshot after %s or refills its quiet failure once",
  async (completion) => {
    const page = fixture();
    const reader = heldReader();

    const handle = page.register({
      enabled: true,
      ...reader.options,
      initialConnection: "keep-completed",
    });

    if (completion === "succeeded") {
      reader.requests[0]!.result.resolve("initial value");
    } else if (completion === "quiet failure") {
      reader.requests[0]!.result.reject(new ApiError("offline", "Device unavailable"));
    } else {
      reader.requests[0]!.result.reject(new ApiError("busy", "Request rejected"));
    }

    await handle.idle();
    const initial = handle.snapshot();

    page.firstConnection();
    if (completion === "quiet failure") {
      expect(reader.requests).toHaveLength(2);
      reader.requests[1]!.result.reject(new ApiError("offline", "Device still unavailable"));
      await handle.idle();
      expect(reader.requests).toHaveLength(2);

      return;
    }

    expect(reader.requests).toHaveLength(1);
    expect(handle.snapshot()).toBe(initial);
  },
);

test.each(["before", "during"] as const)(
  "a partial snapshot with a quiet continuation failure %s first connection starts one full replacement",
  async (connectionTiming) => {
    const page = fixture();
    const reader = heldReader();

    const handle = page.register({
      enabled: true,
      ...reader.options,
      initialConnection: "keep-completed",
    });

    reader.requests[0]!.io.commit(() => reader.values.push("first page"));
    expect(handle.snapshot().valid).toBe(true);
    if (connectionTiming === "during") {
      page.firstConnection();
    }

    reader.requests[0]!.result.reject(new ApiError("offline", "Continuation unavailable"));
    if (connectionTiming === "before") {
      await handle.idle();
      page.firstConnection();
    }

    await vi.waitFor(() => expect(reader.requests).toHaveLength(2));
    expect(reader.requests[1]!.io.recovered).toBe(true);
    expect(handle.snapshot().valid).toBe(false);
    reader.requests[1]!.result.resolve("complete replacement");
    await handle.idle();
    expect(reader.values).toEqual(["first page", "complete replacement"]);
  },
);

test.each(["hidden", "detached", "replaced"] as const)(
  "settling an old snapshot after it is %s cannot trigger a first-connection refill",
  async (replacement) => {
    const page = fixture();
    const reader = heldReader();

    const handle = page.register({
      enabled: true,
      ...reader.options,
      initialConnection: "keep-completed",
    });

    const old = reader.requests[0]!;

    page.firstConnection();
    if (replacement === "hidden") {
      page.hide();
    } else if (replacement === "detached") {
      handle.detach();
    } else {
      const refreshed = handle.refresh();

      reader.requests[1]!.result.resolve("replacement");
      await refreshed;
    }

    old.result.reject(new ApiError("offline", "Old request unavailable"));
    await handle.idle();
    await Promise.resolve();
    expect(reader.requests).toHaveLength(replacement === "replaced" ? 2 : 1);
  },
);

test("a reported snapshot failure settling across first connection remains visible without a retry", async () => {
  const page = fixture();
  const reader = heldReader();

  const handle = page.register({
    enabled: true,
    ...reader.options,
    initialConnection: "keep-completed",
  });

  page.firstConnection();
  const rejected = new ApiError("busy", "Request rejected");

  reader.requests[0]!.result.reject(rejected);
  await handle.idle();
  expect(reader.requests).toHaveLength(1);
  expect(handle.snapshot().error).toBe(rejected);
});
