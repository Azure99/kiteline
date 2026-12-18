// A fake device for directory paging. Cursor semantics come from the agent's real CursorTable:
// idempotent release, conflict after close, busy for a concurrent read, and the device budget.
import { setImmediate } from "node:timers/promises";
import { AppError, type FileListing } from "@kiteline/shared/protocol";
import { ApiError } from "@kiteline/shared/protocol/client";
import { CursorBudget, CursorTable } from "../../agent/src/cursor-budget.js";

export const pageEntries = 2;

interface Gate {
  promise: Promise<void>;
  open(): void;
}

function gate(): Gate {
  let open!: () => void;

  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });

  return { promise, open };
}

interface Value {
  path: string;
  version: number;
  position: number;
}

export function createDirectoryAgent(): {
  log: string[];
  offline: boolean;
  set(path: string, names: string[]): void;
  alias(path: string, canonical: string): void;
  hold(at: string): () => void;
  holdReply(at: string): () => void;
  fail(at: string, error: unknown): void;
  reply: (path: string, cursor?: string) => Promise<void> | undefined;
  holdReleases(): () => void;
  holdRelease(cursor: string): () => void;
  live: () => string[];
  expire: () => Promise<void>;
  names: (path: string) => string[];
  list(
    params: { path: string; cursor?: string },
    signal: AbortSignal,
  ): Promise<FileListing & { resolvedPath: string }>;
  release(id: string): Promise<void>;
} {
  let releaseGate: Gate | undefined;
  const heldReleases = new Map<string, Gate>();

  const table = new CursorTable<Value>(
    new CursorBudget(),
    async () => {
      await releaseGate?.promise;
    },
    { expired: "expired", busy: "busy", ended: "ended" },
  );

  const directories = new Map<string, { names: string[]; version: number }>();
  const aliases = new Map<string, string>();
  const heldReads = new Map<string, Gate[]>();
  const heldReplies = new Map<string, Gate[]>();
  const failures = new Map<string, unknown[]>();
  const key = (path: string, cursor?: string) => `${path} ${cursor ? "next" : "first"}`;

  const take = <T>(map: Map<string, T[]>, path: string, cursor?: string) =>
    map.get(key(path, cursor))?.shift() ?? map.get(path)?.shift();

  const add = <T>(map: Map<string, T[]>, at: string, value: T) =>
    map.set(at, [...(map.get(at) ?? []), value]);

  const agent = {
    /** Each read and release in order: `read <path> <first|next>`, `release`, `released`. */
    log: [] as string[],
    offline: false,
    set(path: string, names: string[]) {
      const version = (directories.get(path)?.version ?? 0) + 1;

      directories.set(path, { names: [...names].sort(), version });
    },
    alias(path: string, canonical: string) {
      aliases.set(path, canonical);
    },
    // `at` is a request path, optionally followed by " first" or " next" to pick the page kind.
    /** Holds the next matching read after it has taken its cursor. */
    hold(at: string) {
      const held = gate();

      add(heldReads, at, held);

      return held.open;
    },
    /** Holds the next matching reply after the device finished it, before the browser sees it. */
    holdReply(at: string) {
      const held = gate();

      add(heldReplies, at, held);

      return held.open;
    },
    /** Fails the next matching request before it reaches the device. */
    fail(at: string, error: unknown) {
      add(failures, at, error);
    },
    reply: (path: string, cursor?: string) => take(heldReplies, path, cursor)?.promise,
    /** Holds cursor cleanup, retaining its real budget slot until the gate opens. */
    holdReleases() {
      const held = gate();

      releaseGate = held;

      return () => {
        if (releaseGate === held) {
          releaseGate = undefined;
        }

        held.open();
      };
    },
    holdRelease(cursor: string): () => void {
      const held = gate();

      heldReleases.set(cursor, held);

      return () => {
        heldReleases.delete(cursor);
        held.open();
      };
    },
    live: () => table.ids(),
    /** Models cursor expiry, e.g. after a release that never reached the device. */
    expire: () => table.close(),
    names: (path: string) => directories.get(aliases.get(path) ?? path)?.names ?? [],

    async list(params: { path: string; cursor?: string }, signal: AbortSignal) {
      await setImmediate();
      const failure = take(failures, params.path, params.cursor);

      if (failure) {
        throw failure;
      }

      if (agent.offline) {
        throw new ApiError("unavailable", "Device offline");
      }

      const path = aliases.get(params.path) ?? params.path;

      agent.log.push(`read ${params.path} ${params.cursor ? "next" : "first"}`);
      const directory = directories.get(path) ?? { names: [], version: 0 };

      try {
        const page = table.acquire(
          params.cursor,
          () => ({ path, version: directory.version, position: 0 }),
          signal,
        );

        let more = false;
        const items: FileListing["entries"]["items"] = [];

        try {
          await take(heldReads, params.path, params.cursor)?.promise;
          await setImmediate();
          page.signal.throwIfAborted();
          const current = directories.get(path) ?? directory;

          if (page.value.path !== path || page.value.version !== current.version) {
            throw new AppError("conflict", "changed");
          }

          const names = current.names.slice(page.value.position, page.value.position + pageEntries);

          page.value.position += names.length;

          items.push(
            ...names.map((name) => ({ path: child(path, name), name, kind: "file" as const })),
          );

          more = page.value.position < current.names.length;
        } finally {
          await page.finish(more);
        }

        return {
          path,
          resolvedPath: `/project/${path}`,
          entries: { items, truncated: more, ...(more ? { nextCursor: page.id } : {}) },
        } satisfies FileListing;
      } catch (error) {
        if (error instanceof AppError) {
          throw new ApiError(error.code, error.message, "failed");
        }

        throw error;
      }
    },

    async release(id: string) {
      agent.log.push("release");
      if (agent.offline) {
        throw new ApiError("unavailable", "Device offline");
      }

      await heldReleases.get(id)?.promise;
      await table.release(id);
      agent.log.push("released");
    },
  };

  return agent;
}

export type DirectoryAgent = ReturnType<typeof createDirectoryAgent>;

function child(path: string, name: string) {
  return path === "." ? name : `${path}/${name}`;
}
