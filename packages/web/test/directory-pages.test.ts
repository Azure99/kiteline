import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, test, vi, type Mock } from "vitest";
import type { FileListing } from "@kiteline/shared/protocol";
import { ApiError } from "@kiteline/shared/protocol/client";
import { createDirectoryPages } from "../src/files/directory-pages";
import { createDirectoryAgent, pageEntries, type DirectoryAgent } from "./directory-agent";
import { agentLimits } from "../../agent/src/limits";

const device = vi.hoisted(() => ({
  agent: undefined as DirectoryAgent | undefined,
  afterResponse: undefined as (() => void) | undefined,
}));

vi.mock("../src/lib/cursors", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/cursors")>();
  const abort = () => new DOMException("The operation was aborted", "AbortError");

  const releaseCursor = async (_device: string, _kind: string, id?: string) => {
    if (id) {
      await device.agent!.release(id).catch(() => {});
    }
  };

  return {
    ...actual,
    releaseCursor,
    // Models cursorRpc: cancel reaches the device, and an abandoned reply returns its token.
    async cursorRpc(
      _device: string,
      _method: string,
      params: { path: string; cursor?: string },
      signal: AbortSignal,
    ) {
      if (signal.aborted) {
        throw abort();
      }

      const cancel = new AbortController();
      const onAbort = () => cancel.abort(abort());

      signal.addEventListener("abort", onAbort, { once: true });
      try {
        let result: FileListing;

        try {
          result = await device.agent!.list(params, cancel.signal);
        } catch (error) {
          await device.agent!.reply(params.path, params.cursor);
          throw error;
        }

        await device.agent!.reply(params.path, params.cursor);
        if (signal.aborted) {
          await releaseCursor("device", "directory", result.entries.nextCursor);
          throw abort();
        }

        const afterResponse = device.afterResponse;

        device.afterResponse = undefined;
        if (afterResponse) {
          queueMicrotask(afterResponse);
        }

        return result;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
  };
});

let current: { agent: DirectoryAgent; store: ReturnType<typeof createDirectoryPages> } | undefined;

beforeEach(() => {
  device.afterResponse = undefined;
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
});

afterEach(async () => {
  if (current) {
    const { agent, store } = current;

    current = undefined;
    try {
      await settle();
      expect(problems(agent, store)).toEqual([]);
    } finally {
      store.dispose();
      await settle();
    }

    expect(agent.live()).toEqual([]);
  }

  vi.unstubAllGlobals();
});

async function settle() {
  for (let i = 0; i < 30; i++) {
    await setImmediate();
  }
}

function names(count: number, prefix = "n") {
  return Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(2, "0")}`);
}

/** Device cursors match page cursors, and each page shows a prefix of its directory. */
function problems(agent: DirectoryAgent, store: ReturnType<typeof createDirectoryPages>) {
  const pages = store.snapshot();
  const held = Object.values(pages).flatMap(({ cursor }) => (cursor ? [cursor] : []));
  const live = agent.live();

  const found = [
    ...live.filter((id) => !held.includes(id)).map(() => "leaked cursor"),
    ...held.filter((id) => !live.includes(id)).map(() => "dangling cursor"),
    ...held.filter((id, index) => held.indexOf(id) !== index).map(() => "duplicate page cursor"),
  ];

  for (const [path, page] of Object.entries(pages)) {
    if (!page.listing) {
      continue;
    }

    const shown = page.listing.entries.items.map(({ name }) => name);
    const all = agent.names(path);

    if (shown.some((name, index) => name !== all[index])) {
      found.push(`${path}: not a prefix`);
    }

    if (page.listing.entries.truncated !== shown.length < all.length) {
      found.push(`${path}: wrong truncation`);
    }
  }

  return found;
}

function fixture(directories: Record<string, string[]> = { ".": names(5) }): {
  agent: ReturnType<typeof createDirectoryAgent>;
  store: ReturnType<typeof createDirectoryPages>;
  onListed: Mock<(listing: FileListing) => void>;
  onResolved: Mock<(requested: string, actual: string) => void>;
  shown: (path?: string) => string[] | undefined;
  reads: () => string[];
} {
  const agent = createDirectoryAgent();

  for (const [path, entries] of Object.entries(directories)) {
    agent.set(path, entries);
  }

  device.agent = agent;
  const onListed = vi.fn<(listing: FileListing) => void>();
  const onResolved = vi.fn<(requested: string, actual: string) => void>();

  const store = createDirectoryPages({
    deviceId: "device",
    workspaceId: "workspace",
    onListed,
    onResolved,
  });

  current = { agent, store };
  store.setActive(true);

  const shown = (path = ".") =>
    store.snapshot()[path]?.listing?.entries.items.map(({ name }) => name);

  /** Device requests since the last call. */
  let seen = 0;

  const reads = () => {
    const next = agent.log.slice(seen).filter((line) => line.startsWith("read"));

    seen = agent.log.length;

    return next;
  };

  return { agent, store, onListed, onResolved, shown, reads };
}

const busy = () => new ApiError("busy", "Too many pending requests for this device");

test("More continues with the published cursor until the directory is complete", async () => {
  const { store, shown, reads } = fixture();

  await store.load(".", "refresh");

  expect(store.snapshot()["."]).toMatchObject({
    busy: false,
    listing: { entries: { truncated: true } },
  });

  await store.load(".", "append");
  await store.load(".", "append");
  expect(shown()).toEqual(names(5));
  expect(store.snapshot()["."]?.cursor).toBeUndefined();
  expect(reads()).toEqual(["read . first", "read . next", "read . next"]);
});

test("stopping keeps an incomplete listing and reactivation rebuilds the shown window", async () => {
  const { store, shown, reads, onListed } = fixture();

  await store.load(".", "refresh");
  await store.load(".", "append");
  store.setActive(false);

  expect(store.snapshot()["."]).toMatchObject({
    cursor: undefined,
    listing: { entries: { truncated: true } },
  });

  expect(onListed.mock.calls[0]?.[0].entries).not.toHaveProperty("nextCursor");
  await settle();
  store.setActive(true);
  reads();
  await store.load(".", "refresh");
  expect(reads()).toEqual(["read . first", "read . next"]);
  await store.load(".", "append");
  expect(shown()).toEqual(names(5));
});

test.each(["online", "offline"] as const)(
  "More without a cursor rebuilds the shown window and reads past it (%s release)",
  async (network) => {
    const { agent, store, shown } = fixture({ ".": names(5), child: ["file"] });

    await store.load(".", "refresh");
    await store.load("child", "refresh");
    agent.offline = network === "offline";
    store.setActive(false);
    await settle();
    agent.offline = false;
    // A release that never reached the device ends when the cursor expires.
    await agent.expire();
    // On mobile activation refreshes only the current child; returning to root does not refresh it.
    store.setActive(true, ["child"]);
    await settle();
    expect(store.snapshot()["."]?.cursor).toBeUndefined();
    await store.load(".", "append");
    expect(shown()).toEqual(names(4));
  },
);

test("stopping detaches the cursor synchronously without changing earlier snapshots", async () => {
  const { agent, store } = fixture();

  await store.load(".", "refresh");
  const earlier = store.snapshot();
  const page = earlier["."]!;
  const cursor = page.cursor!;
  const open = agent.holdReleases();

  store.setActive(false);
  const stopped = store.snapshot();

  expect(stopped).not.toBe(earlier);
  expect(stopped["."]).not.toBe(page);
  expect(stopped["."]?.cursor).toBeUndefined();
  expect(page.cursor).toBe(cursor);
  await settle();
  expect(agent.live()).toContain(cursor);
  open();
  await settle();
  expect(agent.live()).toEqual([]);
  expect(store.snapshot()).toBe(stopped);
});

test("a slow release does not block reading a different directory", async () => {
  const { agent, store, shown } = fixture({ a: names(3), b: names(3) });

  await store.load("a", "refresh");
  const open = agent.holdReleases();

  store.forget("a");
  await store.load("b", "refresh");
  expect(shown("b")).toEqual(names(2));
  open();
});

test.each(["background scope", "manual read"] as const)(
  "%s recovers an old release wait without dropping its cleanup",
  async (owner) => {
    const { agent, store, shown, reads } = fixture();

    await store.load(".", "refresh");
    const open = agent.holdReleases();
    const previous = new AbortController();

    const waiting = store.load(
      ".",
      "background",
      owner === "background scope" ? previous.signal : undefined,
    );

    await settle();
    expect(reads()).toEqual(["read . first"]);
    if (owner === "background scope") {
      previous.abort();
      window.dispatchEvent(new Event("kiteline:connected"));
      const current = new AbortController();

      await store.load(".", "background", current.signal);
    } else {
      window.dispatchEvent(new Event("kiteline:connected"));
      await waiting;
      await settle();
    }

    expect(shown()).toEqual(names(2));
    expect(reads()).toEqual(["read . first"]);
    expect(store.snapshot()["."]?.error).toBeUndefined();
    open();
    await waiting;
    await settle();
  },
);

test("recovery while inactive retires an old release fence before reactivation", async () => {
  const { agent, store, shown, reads } = fixture();

  await store.load(".", "refresh");
  const open = agent.holdReleases();

  store.setActive(false);
  await settle();
  window.dispatchEvent(new Event("kiteline:connected"));
  store.setActive(true);
  await store.load(".", "background");
  expect(reads()).toEqual(["read . first", "read . first"]);
  expect(shown()).toEqual(names(2));
  expect(store.snapshot()["."]?.busy).toBe(false);
  open();
  await settle();
});

test("a group refresh waits for each unfinished directory's cleanup within the device budget", async () => {
  const paths = names(agentLimits.cursorsPerDevice, "d");
  const { agent, store } = fixture(Object.fromEntries(paths.map((path) => [path, names(3)])));

  for (const path of paths) {
    await store.load(path, "refresh");
  }

  expect(agent.live()).toHaveLength(agentLimits.cursorsPerDevice);
  const open = agent.holdReleases();

  try {
    store.setActive(false);
    store.setActive(true, paths);
    store.refresh();
    await settle();
    expect(agent.live()).toHaveLength(agentLimits.cursorsPerDevice);
  } finally {
    open();
  }

  await vi.waitFor(() => {
    for (const path of paths) {
      expect(store.snapshot()[path]?.busy).toBe(false);
      expect(store.snapshot()[path]?.error).toBeUndefined();
      expect(store.snapshot()[path]?.listing?.entries.items).toHaveLength(pageEntries);
    }

    expect(agent.live()).toHaveLength(agentLimits.cursorsPerDevice);
  });
});

test("a group refresh submits enabled children before a held parent finishes", async () => {
  const { agent, store, reads } = fixture({ ".": names(3), child: names(3), hidden: names(3) });

  await store.load(".", "refresh");
  await store.load("child", "refresh");
  await store.load("hidden", "refresh");
  store.setActive(true, [".", "child"]);
  await settle();
  reads();
  const finishParent = agent.holdReply(".");

  try {
    store.refresh();
    await settle();
    expect(reads().sort()).toEqual(["read . first", "read child first"]);
    expect(store.snapshot()["."]?.busy).toBe(true);
    expect(store.snapshot().child?.busy).toBe(false);
    expect(store.snapshot().hidden?.busy).toBe(false);
  } finally {
    finishParent();
  }

  await settle();
  expect(store.snapshot()["."]?.busy).toBe(false);
});

test.each([
  ["stop and activation, then refresh", "refresh"],
  ["stop and activation, then More", "append"],
  ["forget, then refresh", "forget"],
  ["refresh during a refresh", "twice"],
] as const)("%s reads only after the earlier cursor closed", async (_label, action) => {
  const { agent, store, shown, reads } = fixture();

  await store.load(".", "refresh");
  await store.load(".", "append");
  reads();
  const open = agent.holdReleases();
  let earlier: Promise<unknown> = Promise.resolve();

  if (action === "forget") {
    store.forget(".");
  } else if (action === "twice") {
    earlier = store.load(".", "refresh");
  } else {
    store.setActive(false);
    store.setActive(true);
  }

  const next = store.load(".", action === "append" ? "append" : "refresh");

  await settle();
  expect(reads()).toEqual([]);
  open();
  await Promise.all([earlier, next]);
  expect(reads()[0]).toBe("read . first");

  function expectedNames(): string[] {
    if (action === "forget") {
      return names(2);
    }

    return action === "append" ? names(5) : names(4);
  }

  expect(shown()).toEqual(expectedNames());
});

test("More while a continuation is in flight shows contiguous pages after another event loop turn", async () => {
  const { agent, store, shown } = fixture({ ".": names(7) });

  await store.load(".", "refresh");
  const open = agent.hold(". next");
  const first = store.load(".", "append");

  await setImmediate();
  const second = store.load(".", "append");

  open();
  await Promise.all([first, second]);
  await settle();
  expect(store.snapshot()["."]?.error).toBeUndefined();
  expect(shown()).toEqual(names(4));
});

test("More during a refresh is ignored and the refresh completes", async () => {
  const { store, shown } = fixture();

  await store.load(".", "refresh");
  const refresh = store.load(".", "refresh");

  await expect(store.load(".", "append")).resolves.toBeUndefined();
  await refresh;
  expect(shown()).toEqual(names(2));
});

test("stop aborts in-flight reads and ignores loads while inactive", async () => {
  const { agent, store, onListed } = fixture({ ".": names(3), child: names(3), pending: names(3) });

  await store.load(".", "refresh");
  await store.load("child", "refresh");
  const open = agent.hold("pending");
  const read = store.load("pending", "refresh");

  await settle();
  onListed.mockClear();
  store.setActive(false);
  await expect(store.load("from-write-event", "refresh")).resolves.toBeUndefined();
  open();
  await read;
  expect(onListed).not.toHaveBeenCalled();
  expect(store.snapshot().pending).toEqual({ busy: false, error: undefined });
  expect(store.snapshot()["from-write-event"]).toBeUndefined();
  store.setActive(true);
});

test("a continuation of a changed directory rereads from the first page", async () => {
  const { agent, store, shown, reads } = fixture();

  await store.load(".", "refresh");
  agent.set(".", ["a", ...names(5)]);
  await store.load(".", "append");
  expect(reads()).toEqual(["read . first", "read . next", "read . first"]);
  expect(store.snapshot()["."]?.error).toBeUndefined();
  expect(shown()).toEqual(["a", "n00"]);
});

test("background events during a read coalesce into one follow-up", async () => {
  const { agent, store, shown, reads } = fixture();
  const open = agent.hold(".");
  const read = store.load(".", "refresh");

  await settle();
  await store.load(".", "background");
  await store.load(".", "background");
  agent.set(".", ["a", "b", "c"]);
  open();
  await read;
  await settle();
  expect(reads()).toEqual(["read . first", "read . first"]);
  expect(shown()).toEqual(["a", "b"]);
});

test("snapshot identity changes only on publication and unsubscribed listeners are ignored", async () => {
  const { store } = fixture();
  const listener = vi.fn();
  const unsubscribe = store.subscribe(listener);
  const initial = store.snapshot();

  expect(store.snapshot()).toBe(initial);
  await store.load(".", "refresh");
  expect(store.snapshot()).not.toBe(initial);
  expect(listener).toHaveBeenCalled();
  listener.mockClear();
  unsubscribe();
  store.forget(".");
  expect(listener).not.toHaveBeenCalled();
});

test("a canonical path refreshed during alias cleanup keeps its newer listing", async () => {
  const { agent, store, shown } = fixture({ canonical: names(3, "old") });

  agent.alias("alias", "canonical");
  await store.load("canonical", "refresh");
  const open = agent.holdReleases();
  const alias = store.load("alias", "refresh");

  await settle();
  const canonical = store.load("canonical", "refresh");

  agent.set("canonical", names(3, "new"));
  open();
  await Promise.all([alias, canonical]);
  expect(store.snapshot().alias).toBeUndefined();
  expect(shown("canonical")).toEqual(names(2, "new"));
});

test("an alias read that started before a canonical refresh does not replace the newer page", async () => {
  const { agent, store, shown } = fixture({ canonical: names(3, "old") });

  agent.alias("alias", "canonical");
  await store.load("canonical", "refresh");
  const deliver = agent.holdReply("alias");
  const alias = store.load("alias", "refresh");

  await settle();
  agent.set("canonical", names(3, "new"));
  await store.load("canonical", "refresh");
  deliver();
  await alias;
  expect(store.snapshot().alias).toBeUndefined();
  expect(shown("canonical")).toEqual(names(2, "new"));
  expect(store.snapshot().canonical?.cursor).toBeDefined();
});

test.each(["refresh", "append"] as const)(
  "an alias that finishes before a canonical %s does not take its page",
  async (mode) => {
    const { agent, store, shown, onListed, onResolved } = fixture({ canonical: names(5) });

    agent.alias("alias", "canonical");
    if (mode === "append") {
      await store.load("canonical", "refresh");
    }

    const open = agent.hold("canonical");
    const canonical = store.load("canonical", mode);

    await settle();
    const page = store.snapshot().canonical;

    onListed.mockClear();
    await store.load("alias", "refresh");
    expect(store.snapshot().alias).toBeUndefined();
    expect(store.snapshot().canonical).toBe(page);
    expect(onListed).not.toHaveBeenCalled();
    expect(onResolved).toHaveBeenCalledWith("alias", "canonical");
    open();
    await canonical;
    expect(shown("canonical")).toEqual(names(mode === "append" ? 4 : 2));
  },
);

test.each([
  ["first page", "forget"],
  ["first page", "stop"],
  ["loaded window", "forget"],
  ["loaded window", "stop"],
] as const)(
  "an abort at the response handoff of a %s releases its cursor after %s",
  async (phase, action) => {
    const { agent, store, shown, onListed } = fixture({ a: names(1), b: names(5) });

    if (phase === "loaded window") {
      await store.load("b", "refresh");
      await store.load("b", "append");
    }

    const openB = agent.holdReply("b first");
    const readingB = store.load("b", "refresh");

    await settle();
    const openA = agent.holdReply("a");
    const readingA = store.load("a", "refresh");

    await settle();
    onListed.mockClear();

    onListed.mockImplementation((value) => {
      if (value.path !== "a") {
        return;
      }

      if (action === "forget") {
        store.forget("b");
      } else {
        store.setActive(false);
      }
    });

    // Both replies pass the helper's abort check before either store continuation runs.
    openA();
    openB();
    await Promise.all([readingA, readingB]);
    expect(onListed).toHaveBeenCalledOnce();
    if (action === "forget") {
      expect(store.snapshot().b).toBeUndefined();
    } else {
      expect(store.snapshot().b?.busy).toBe(false);
      expect(shown("b")).toEqual(phase === "loaded window" ? names(4) : undefined);
    }
  },
);

test.each(["refresh", "append"] as const)(
  "a busy continuation while rebuilding for %s releases its cursor and keeps the old window",
  async (mode) => {
    const { agent, store, onListed } = fixture();

    await store.load(".", "refresh");
    await store.load(".", "append");
    if (mode === "append") {
      store.setActive(false);
      await settle();
      store.setActive(true);
    }

    const previous = store.snapshot()["."]?.listing;
    const error = busy();

    agent.fail(". next", error);
    onListed.mockClear();
    await store.load(".", mode);
    expect(store.snapshot()["."]?.listing).toEqual(previous);
    expect(store.snapshot()["."]).toMatchObject({ cursor: undefined, busy: false, error });
    expect(onListed).not.toHaveBeenCalled();
  },
);

test("a busy continuation keeps the published cursor for the next More", async () => {
  const { agent, store, shown, reads } = fixture();

  await store.load(".", "refresh");
  const cursor = store.snapshot()["."]?.cursor;
  const error = busy();

  agent.fail(". next", error);
  await store.load(".", "append");
  expect(store.snapshot()["."]).toMatchObject({ cursor, busy: false, error });
  expect(shown()).toEqual(names(2));
  expect(agent.live()).toContain(cursor);
  await store.load(".", "append");
  expect(reads()).toEqual(["read . first", "read . next"]);
  expect(shown()).toEqual(names(4));
});

test.each(["refresh", "append"] as const)(
  "a refresh waits for a failed %s rebuild's cursor to close",
  async (mode) => {
    const { agent, store, shown, reads } = fixture({ ".": names(7) });

    await store.load(".", "refresh");
    await store.load(".", "append");
    if (mode === "append") {
      store.setActive(false);
      await settle();
      store.setActive(true);
    }

    reads();
    agent.fail(". next", busy());
    const open = agent.hold(". first");
    const failed = store.load(".", mode);

    await settle();
    const closing = agent.holdReleases();

    open();
    await settle();
    const refreshed = store.load(".", "refresh");

    await settle();
    expect(reads()).toEqual(["read . first"]);
    closing();
    await Promise.all([failed, refreshed]);
    expect(reads()).toEqual(["read . first", "read . next"]);
    expect(store.snapshot()["."]?.error).toBeUndefined();
    expect(shown()).toEqual(names(4));
  },
);

test.each(["refresh", "deactivate", "forget"] as const)(
  "%s closes a rebuild's cursor and reads after it closed",
  async (action) => {
    const { agent, store, shown, reads } = fixture({ ".": names(7) });

    await store.load(".", "refresh");
    await store.load(".", "append");
    const open = agent.hold(". next");
    const oldRead = store.load(".", "refresh");

    await settle();
    reads();
    const closing = agent.holdReleases();

    if (action === "deactivate") {
      store.setActive(false);
      store.setActive(true);
    } else if (action === "forget") {
      store.forget(".");
    }

    const nextRead = store.load(".", "refresh");

    await settle();
    expect(reads()).toEqual([]);
    open();
    closing();
    await Promise.all([oldRead, nextRead]);
    expect(reads()[0]).toBe("read . first");
    expect(store.snapshot()["."]?.error).toBeUndefined();
    expect(shown()).toEqual(names(action === "forget" ? 2 : 4));
  },
);

test("forgetting an alias during canonical cleanup keeps the canonical listing", async () => {
  const { agent, store, shown, onListed } = fixture({ canonical: names(3, "old") });

  agent.alias("alias", "canonical");
  await store.load("canonical", "refresh");
  const closing = agent.holdReleases();
  const alias = store.load("alias", "refresh");

  await settle();
  store.forget("alias");
  closing();
  await alias;
  expect(store.snapshot().alias).toBeUndefined();
  expect(shown("canonical")).toEqual(names(2, "old"));
  expect(onListed).toHaveBeenCalledOnce();
});

test("two aliases waiting on the same canonical release publish only one replacement", async () => {
  const { agent, store, onListed } = fixture({ canonical: names(5) });

  agent.alias("first", "canonical");
  agent.alias("second", "canonical");
  await store.load("canonical", "refresh");
  onListed.mockClear();
  const close = agent.holdReleases();

  store.setActive(false);
  store.setActive(true);
  const first = store.load("first", "refresh");
  const second = store.load("second", "refresh");

  await settle();
  expect(agent.live()).toHaveLength(3);
  close();
  await Promise.all([first, second]);
  await settle();
  expect(agent.live()).toEqual([store.snapshot().canonical?.cursor]);
  expect(onListed).toHaveBeenCalledTimes(1);
});

test("a replacement waits for an abandoned first response's cleanup at the device budget", async () => {
  const paths = [...names(15), "pending"];

  const { agent, store, reads } = fixture(
    Object.fromEntries(paths.map((path) => [path, names(5)])),
  );

  for (const path of paths.slice(0, 15)) {
    await store.load(path, "refresh");
  }

  const deliver = agent.holdReply("pending");
  const old = store.load("pending", "refresh");

  await settle();
  expect(agent.live()).toHaveLength(16);
  store.forget("pending");
  const close = agent.holdReleases();

  deliver();
  await settle();
  expect(agent.log.at(-1)).toBe("release");
  reads();
  const next = store.load("pending", "refresh");

  await settle();
  const started = reads();

  close();
  await Promise.all([old, next]);
  expect(store.snapshot().pending?.error).toBeUndefined();
  expect(started).toEqual([]);
});

test.each(["immediate", "next microtask"] as const)(
  "cancellation at the %s first-response handoff keeps the release barrier",
  async (handoff) => {
    const paths = [...names(15), "pending"];

    const { agent, store, reads } = fixture(
      Object.fromEntries(paths.map((path) => [path, names(5)])),
    );

    for (const path of paths.slice(0, 15)) {
      await store.load(path, "refresh");
    }

    reads();
    const close = agent.holdReleases();
    let next: Promise<unknown> | undefined;

    const replace = () => {
      next = store.load("pending", "refresh");
    };

    device.afterResponse = () => {
      if (handoff === "next microtask") {
        queueMicrotask(replace);
      } else {
        replace();
      }
    };

    const old = store.load("pending", "refresh");

    await settle();
    expect(agent.live()).toHaveLength(16);
    const started = reads();

    close();
    await Promise.all([old, next]);
    expect(store.snapshot().pending?.error).toBeUndefined();
    expect(started).toEqual(["read pending first"]);
  },
);

test("closing a known rebuild cursor lets a replacement finish before the old response arrives", async () => {
  const { agent, store, shown } = fixture({ ".": names(7) });

  await store.load(".", "refresh");
  await store.load(".", "append");
  const deliver = agent.holdReply(". next");
  const old = store.load(".", "refresh");

  await settle();
  const close = agent.holdReleases();
  const next = store.load(".", "refresh");

  await settle();
  expect(agent.log.at(-1)).toBe("release");
  close();
  await settle();
  const result = store.snapshot()["."];

  deliver();
  await Promise.all([old, next]);
  expect(result?.busy).toBe(false);
  expect(shown(".")).toEqual(names(4));
});

test("repeated inactive scopes keep the same directory snapshot", async () => {
  const { store } = fixture();

  await store.load(".", "refresh");
  store.setActive(false, ["."]);
  await settle();
  const snapshot = store.snapshot();
  const published = vi.fn();
  const unsubscribe = store.subscribe(published);

  store.setActive(false, ["."]);
  store.setActive(false, ["."]);
  expect(store.snapshot()).toBe(snapshot);
  expect(published).not.toHaveBeenCalled();
  unsubscribe();
});

test("deactivation releases an alias page before its canonical reader is enabled", async () => {
  const { agent, store, shown } = fixture({ canonical: names(3) });

  agent.alias("alias", "canonical");
  await store.load("alias", "refresh");
  expect(store.snapshot().canonical?.cursor).toBeDefined();
  store.setActive(false);
  expect(store.snapshot().canonical?.cursor).toBeUndefined();
  await settle();
  expect(agent.live()).toEqual([]);
  expect(shown("canonical")).toEqual(names(2));
});

test.each([false, true])(
  "reactivation and visible path changes keep the displayed window (mobile: %s)",
  async (mobile) => {
    const { store, shown, reads } = fixture({ ".": names(5), child: names(3) });

    store.setActive(true, ["."]);
    await settle();
    await store.load(".", "append");
    expect(shown()).toEqual(names(4));
    store.setActive(false, ["."]);
    store.setActive(false, ["."]);
    const paths = mobile ? ["child"] : [".", "child"];

    store.setActive(true, paths);
    await settle();
    expect(shown("child")).toEqual(names(2));
    expect(shown()).toEqual(names(4));
    if (mobile) {
      expect(store.snapshot()["."]?.cursor).toBeUndefined();
    }

    reads();
    store.setActive(true, [...paths]);
    await settle();
    expect(reads()).toEqual([]);
    store.setActive(true, ["."]);
    await settle();
    expect(shown()).toEqual(names(4));
    expect(store.snapshot().child?.cursor).toBeUndefined();
  },
);

test("a duplicate request ID returns the unused continuation before rebuilding from the first page", async () => {
  const { agent, store, shown } = fixture();

  await store.load(".", "refresh");
  const previousCursor = store.snapshot()["."]?.cursor;

  expect(previousCursor).toBeDefined();
  agent.log.length = 0;
  agent.fail(". next", new ApiError("conflict", "Duplicate request ID"));
  await store.load(".", "append");
  expect(agent.log.slice(0, 3)).toEqual(["release", "released", "read . first"]);
  expect(agent.live()).not.toContain(previousCursor);
  expect(shown()).toEqual(names(2));
  expect(store.snapshot()["."]?.error).toBeUndefined();
});

test("cancelling an alias during canonical cleanup returns its handed-off cursor", async () => {
  const { agent, store, onListed } = fixture({ canonical: ["a", "b", "c"] });

  agent.alias("alias", "canonical");
  await store.load("canonical", "refresh");
  const original = store.snapshot().canonical!.listing;
  const canonicalCursor = store.snapshot().canonical!.cursor!;
  const closeCanonical = agent.holdRelease(canonicalCursor);
  const scope = new AbortController();
  const alias = store.load("alias", "refresh", scope.signal);

  try {
    await settle();
    expect(agent.live()).toHaveLength(2);
    expect(store.snapshot().canonical).toMatchObject({ cursor: undefined, listing: original });
    expect(store.snapshot().alias?.busy).toBe(true);
    scope.abort();
    await alias;
    await settle();
    expect(agent.live()).toEqual([canonicalCursor]);
    expect(store.snapshot().alias?.listing).toBeUndefined();
    expect(onListed).toHaveBeenCalledOnce();
  } finally {
    closeCanonical();
  }

  await settle();
  expect(agent.live()).toEqual([]);
  expect(store.snapshot().canonical?.listing).toBe(original);
  expect(store.snapshot().alias?.listing).toBeUndefined();
  expect(onListed).toHaveBeenCalledOnce();
});

test("a late conflict cannot clear a newer directory More target across two recoveries", async () => {
  const entries = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const { agent, store, shown } = fixture({ ".": entries });

  await store.load(".", "refresh");
  expect(shown()).toEqual(entries.slice(0, 2));
  agent.set(".", entries);
  const deliverConflict = agent.holdReply(". next");
  const old = store.load(".", "append");

  await settle();
  window.dispatchEvent(new Event("kiteline:connected"));
  await old;
  await settle();
  expect(shown()).toEqual(entries.slice(0, 4));
  const currentCursor = store.snapshot()["."]?.cursor;
  const deliverMore = agent.holdReply(". next");
  const current = store.load(".", "append");

  await settle();
  expect(store.snapshot()["."]?.busy).toBe(true);
  deliverConflict();
  await settle();
  window.dispatchEvent(new Event("kiteline:connected"));
  await current;
  await settle();
  expect(shown()).toEqual(entries.slice(0, 6));
  deliverMore();
  await settle();
  expect(agent.live()).toEqual([store.snapshot()["."]?.cursor]);
  expect(store.snapshot()["."]?.cursor).not.toBe(currentCursor);
  await store.load(".", "append");
  expect(shown()).toEqual(entries);
  expect(agent.live()).toEqual([]);
});
