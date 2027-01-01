import type { Entry, FileListing } from "@kiteline/shared/protocol";
import { cursorRpc, releaseCursor } from "../lib/cursors";
import { classifyReadFailure } from "../lib/read-failure";
import { readController, type ReadHandle, type ReadIO } from "../lib/read-controller";
import { isWithin, parentPath } from "./paths";
import { deviceFilesResource } from "./read-resource";

type LoadedListing = Omit<FileListing, "entries"> & {
  entries: Omit<FileListing["entries"], "nextCursor">;
};

export interface DirectoryPage {
  listing?: LoadedListing;
  cursor?: string;
  busy: boolean;
  error?: unknown;
}

export type DirectoryReadMode = "refresh" | "append" | "background";

interface ReadRequest {
  firstPage?: Promise<FileListing>;
  cursor?: string;
}

interface DirectoryRead {
  handle: ReadHandle;
  request?: ReadRequest;
  minimum?: number;
  continuation?: string;
  cleanup: Set<Promise<void>>;
}

export function createDirectoryPages({
  deviceId,
  workspaceId,
  onListed,
  onResolved,
}: {
  deviceId: string;
  workspaceId: string;
  onListed(listing: LoadedListing): void;
  onResolved?(requested: string, actual: string): void;
}): {
  snapshot(): Record<string, DirectoryPage>;
  isMissingFromListing(path: string): boolean;
  subscribe(listener: () => void): () => void;
  load(path: string, mode: DirectoryReadMode, scope?: AbortSignal): Promise<void>;
  forget(path: string): void;
  setActive(active: boolean, paths?: readonly string[]): void;
  refresh(): void;
  queueRefresh(): void;
  dispose(): void;
} {
  let pages: Record<string, DirectoryPage> = {};
  let enabled = false;
  const listeners = new Set<() => void>();
  const reads = new Map<string, DirectoryRead>();

  function publish(next: Record<string, DirectoryPage>): void {
    pages = next;
    for (const listener of listeners) {
      listener();
    }
  }

  function trackCleanup(read: DirectoryRead, pending: Promise<unknown>): void {
    const cleanup = read.cleanup;

    const settled = pending.then(
      () => undefined,
      () => undefined,
    );

    cleanup.add(settled);
    void settled.then(() => cleanup.delete(settled));
  }

  function release(path: string, cursor: string | undefined): void {
    const read = reads.get(path);

    if (!cursor) {
      return;
    }

    const closing = releaseCursor(deviceId, "directory", cursor);

    if (read) {
      trackCleanup(read, closing);
    }
  }

  function takeReadCursor(request: ReadRequest): string | undefined {
    const cursor = request.cursor;

    request.cursor = undefined;

    return cursor;
  }

  function withoutCursors(match: (path: string) => boolean): Record<string, DirectoryPage> {
    const next = { ...pages };

    for (const [path, page] of Object.entries(pages)) {
      if (!match(path) || !page.cursor) {
        continue;
      }

      release(path, page.cursor);
      next[path] = { ...page, cursor: undefined };
    }

    return next;
  }

  function cancelOwned(path: string, read: DirectoryRead): void {
    const request = read.request;

    read.request = undefined;
    if (request) {
      if (request.firstPage) {
        trackCleanup(read, request.firstPage);
      }

      release(path, takeReadCursor(request));
    }

    read.continuation = undefined;
    const next = withoutCursors((entry) => entry === path);

    if (next[path]) {
      next[path] = { ...next[path], busy: false };
    }

    publish(next);
  }

  function updateDirectoryRead(
    path: string,
    read: DirectoryRead,
    { enabled }: { enabled: boolean },
  ): void {
    read.handle.update({
      enabled,
      resource: deviceFilesResource(deviceId),
      dependencies: [deviceId, workspaceId, path],
      cancelled: () => cancelOwned(path, read),
      read: (io) => readListing(path, read, io),
    });
  }

  function getRead(path: string): DirectoryRead {
    const existing = reads.get(path);

    if (existing) {
      return existing;
    }

    const read: DirectoryRead = {
      handle: readController.register({
        enabled: false,
        read: (io) => readListing(path, read, io),
      }),
      cleanup: new Set(),
    };

    reads.set(path, read);
    updateDirectoryRead(path, read, { enabled: false });

    read.handle.subscribe(() => {
      const state = read.handle.snapshot();
      const page = pages[path];

      if (!page || (page.busy === state.busy && page.error === state.error)) {
        return;
      }

      publish({ ...pages, [path]: { ...page, busy: state.busy, error: state.error } });
    });

    return read;
  }

  async function waitForCleanup(read: DirectoryRead, signal: AbortSignal): Promise<void> {
    while (read.cleanup.size) {
      signal.throwIfAborted();
      await Promise.all(read.cleanup);
    }

    signal.throwIfAborted();
  }

  function list(path: string, request: ReadRequest, signal: AbortSignal): Promise<FileListing> {
    const page = cursorRpc(
      deviceId,
      "files.list",
      { workspaceId, path, cursor: request.cursor },
      signal,
    );

    if (!request.cursor) {
      request.firstPage = page;
    }

    return page;
  }

  async function readListing(path: string, read: DirectoryRead, io: ReadIO): Promise<void> {
    if (io.recovered) {
      read.cleanup = new Set();
    }

    await waitForCleanup(read, io.signal);
    const request: ReadRequest = {};
    const initialPages = pages;
    const previous = pages[path]?.listing;
    const continuation = read.continuation;

    read.continuation = undefined;
    read.request = request;
    let items: Entry[] = [];
    let minimum = Math.max(previous?.entries.items.length ?? 0, read.minimum ?? 0);
    let appending = !!continuation && pages[path]?.cursor === continuation;

    if (appending) {
      request.cursor = continuation;
      items = previous?.entries.items.slice() ?? [];
      publish({ ...pages, [path]: { ...pages[path]!, cursor: undefined } });
    } else {
      const next = withoutCursors((entry) => entry === path);

      publish({
        ...next,
        [path]: { ...next[path], busy: true, error: read.handle.snapshot().error },
      });

      await waitForCleanup(read, io.signal);
    }

    let result: FileListing;

    while (true) {
      try {
        result = await list(path, request, io.signal);
        if (io.signal.aborted) {
          release(path, result.entries.nextCursor);
          io.signal.throwIfAborted();
        }
      } catch (error) {
        if (io.signal.aborted) {
          throw error;
        }

        const failure = classifyReadFailure(error);

        if (appending && failure.cursor === "not-forwarded") {
          const cursor = takeReadCursor(request);

          read.request = undefined;
          io.commit(() => publish({ ...pages, [path]: { ...pages[path]!, cursor } }));
          throw error;
        }

        const cursor = takeReadCursor(request);

        if (cursor && failure.cursor !== "closed" && failure.cursor !== "expired") {
          release(path, cursor);
        }

        // A rejected request ID rebuilds paging; the directory dialog keeps its current page.
        const restart = failure.cursor === "expired" || failure.cursor === "request-id-conflict";

        if (appending && restart) {
          appending = false;
          items = [];
          minimum = previous?.entries.items.length ?? 0;
          read.minimum = undefined;
          continue;
        }

        read.request = undefined;
        throw error;
      }

      request.cursor = result.entries.nextCursor;
      items.push(...result.entries.items);
      if (appending || items.length >= minimum || !request.cursor) {
        break;
      }
    }

    const listing: LoadedListing = {
      ...result,
      entries: { items: items.sort(compareEntries), truncated: result.entries.truncated },
    };

    const alias = result.path !== path;
    const initial = initialPages[result.path];

    const replace =
      !alias || (pages[result.path] === initial && !reads.get(result.path)?.handle.snapshot().busy);

    if (alias && replace) {
      publish(withoutCursors((entry) => entry === result.path));
      const canonical = reads.get(result.path);

      if (canonical) {
        await waitForCleanup(canonical, io.signal);
      }
    }

    io.signal.throwIfAborted();
    const cursor = takeReadCursor(request);

    read.request = undefined;

    io.commit(() => {
      if (
        alias &&
        (!replace ||
          reads.get(result.path)?.handle.snapshot().busy ||
          pages[result.path]?.listing !== initial?.listing)
      ) {
        release(path, cursor);
        const next = withoutCursors((entry) => entry === path);

        delete next[path];
        publish(next);
        onResolved?.(path, result.path);

        return;
      }

      const next = { ...pages };

      delete next[path];
      read.minimum = undefined;
      if (alias) {
        getRead(result.path);
      }

      publish({ ...next, [result.path]: { listing, cursor, busy: false } });
      onListed(listing);
      if (alias) {
        onResolved?.(path, result.path);
      }
    });
  }

  async function load(path: string, mode: DirectoryReadMode, scope?: AbortSignal): Promise<void> {
    if (!enabled || scope?.aborted) {
      return;
    }

    const read = getRead(path);

    if (mode === "append" && read.handle.snapshot().busy) {
      return;
    }

    if (mode === "background" && read.handle.snapshot().busy) {
      read.handle.queueRefresh();

      return;
    }

    if (mode === "append") {
      const page = pages[path];

      read.minimum = (page?.listing?.entries.items.length ?? 0) + 1;
      if (read.handle.enabled) {
        read.continuation = page?.cursor;
      }
    } else if (mode === "refresh") {
      read.minimum = undefined;
    }

    const stop = (): void => read.handle.stop();

    scope?.addEventListener("abort", stop, { once: true });
    try {
      if (!read.handle.enabled) {
        updateDirectoryRead(path, read, { enabled: true });
      } else {
        await read.handle.refresh();
      }

      await read.handle.idle();
    } finally {
      scope?.removeEventListener("abort", stop);
    }
  }

  function setActive(active: boolean, paths: readonly string[] = []): void {
    enabled = active;
    if (active) {
      for (const path of paths) {
        getRead(path);
      }
    }

    for (const [path, read] of reads) {
      updateDirectoryRead(path, read, { enabled: active && paths.includes(path) });
    }

    if (!active && Object.values(pages).some((page) => page.cursor)) {
      publish(withoutCursors(() => true));
    }
  }

  function forget(path: string): void {
    for (const [key, read] of reads) {
      if (!isWithin(key, path)) {
        continue;
      }

      updateDirectoryRead(key, read, { enabled: false });
      read.minimum = undefined;
    }

    const next = withoutCursors((key) => isWithin(key, path));

    publish(Object.fromEntries(Object.entries(next).filter(([key]) => !isWithin(key, path))));
  }

  return {
    snapshot: () => pages,
    isMissingFromListing(path: string): boolean {
      const folder: string = parentPath(path);
      const entries: LoadedListing["entries"] | undefined = pages[folder]?.listing?.entries;

      // Inactive directories retain their last listing, even when the new read fails.
      if (!entries || entries.truncated || !reads.get(folder)?.handle.snapshot().valid) {
        return false;
      }

      return !entries.items.some((entry: Entry): boolean => entry.path === path);
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
    load,
    forget,
    setActive,
    refresh(): void {
      for (const read of reads.values()) {
        if (!read.handle.enabled) {
          continue;
        }

        read.minimum = undefined;
        void read.handle.refresh();
      }
    },
    queueRefresh(): void {
      for (const read of reads.values()) {
        read.handle.queueRefresh();
      }
    },
    dispose(): void {
      setActive(false);
      for (const read of reads.values()) {
        read.handle.detach();
      }

      reads.clear();
    },
  };
}

function compareEntries(left: Entry, right: Entry): number {
  return (
    Number(right.kind === "directory") - Number(left.kind === "directory") ||
    left.name.localeCompare(right.name)
  );
}
