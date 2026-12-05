import type { Entry, FileListing } from "@kiteline/shared/protocol";
import { ApiError } from "@kiteline/shared/protocol/client";
import { cursorRpc, releaseCursor } from "../lib/cursors";
import { isWithin } from "./paths";

// A device holds at most `cursorsPerDevice` cursors. A read of a path therefore waits until every
// release started for that path has settled (failed releases included); otherwise a stop followed
// by an activation refresh of several unfinished directories can exhaust the budget and fail with
// busy.
//
// Each token has one owner: the request that received it until it is published, then the page,
// then `releases` once closing starts. Ownership moves synchronously, so a token is never both
// published and closing. `cursorRpc` releases tokens in responses it does not hand over; a
// cancelled first page therefore stays in `releases` until its response settles.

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
  path: string;
  controller: AbortController;
  /** The first page response, whose token is unknown until it arrives. */
  firstPage?: Promise<unknown>;
  cursor?: string;
}

export function createDirectoryPages({
  deviceId,
  workspaceId,
  onListed,
}: {
  deviceId: string;
  workspaceId: string;
  onListed(listing: LoadedListing): void;
}) {
  let pages: Record<string, DirectoryPage> = {};
  let enabled = false;
  const listeners = new Set<() => void>();
  const requests = new Map<string, ReadRequest>();
  const queued = new Set<string>();
  const releases = new Map<string, Set<Promise<void>>>();

  function publish(next: Record<string, DirectoryPage>) {
    pages = next;
    for (const listener of listeners) listener();
  }

  function trackRelease(path: string, settled: Promise<unknown>) {
    const pending = releases.get(path) ?? new Set<Promise<void>>();
    const closing = settled.then(done, done);
    function done() {
      pending.delete(closing);
      if (!pending.size && releases.get(path) === pending) releases.delete(path);
    }
    pending.add(closing);
    releases.set(path, pending);
  }

  function release(path: string, cursor: string | undefined) {
    if (cursor) trackRelease(path, releaseCursor(deviceId, "directory", cursor));
  }

  async function waitForReleases(path: string, signal?: AbortSignal) {
    let pending = releases.get(path);
    while (pending && !signal?.aborted) {
      await Promise.all(pending);
      pending = releases.get(path);
    }
  }

  /** Takes the cursors of the matching pages and starts closing them. */
  function withoutCursors(match: (path: string) => boolean) {
    const next = { ...pages };
    for (const [path, page] of Object.entries(pages))
      if (match(path) && page.cursor) {
        release(path, page.cursor);
        next[path] = { ...page, cursor: undefined };
      }
    return next;
  }

  function takeReadCursor(request: ReadRequest) {
    const cursor = request.cursor;
    request.cursor = undefined;
    return cursor;
  }

  function cancel(request: ReadRequest) {
    if (request.firstPage) trackRelease(request.path, request.firstPage);
    release(request.path, takeReadCursor(request));
    request.controller.abort();
  }

  /** Hands a response token to the request, or releases it if the request was cancelled. */
  function adopt(request: ReadRequest, cursor: string | undefined) {
    if (request.controller.signal.aborted) {
      release(request.path, cursor);
      return false;
    }
    request.cursor = cursor;
    return true;
  }

  function list(request: ReadRequest, cursor: string | undefined) {
    const { path, controller } = request;
    return cursorRpc(deviceId, "files.list", { workspaceId, path, cursor }, controller.signal);
  }

  /** Reads from the first page until `minimum` entries are loaded; the request owns the cursor. */
  async function readWindow(request: ReadRequest, minimum: number) {
    const items: Entry[] = [];
    let result: FileListing;
    do {
      try {
        const page = list(request, request.cursor);
        request.firstPage ??= page;
        result = await page;
      } catch (error) {
        release(request.path, takeReadCursor(request));
        throw error;
      }
      if (!adopt(request, result.entries.nextCursor)) return;
      items.push(...result.entries.items);
    } while (items.length < minimum && request.cursor);
    return { result, items };
  }

  async function load(path: string, mode: DirectoryReadMode): Promise<LoadedListing | undefined> {
    // Writes and operation events while inactive are covered by the next activation refresh.
    if (!enabled) return;
    const previousRequest = requests.get(path);
    if (previousRequest) {
      if (mode === "background") queued.add(path);
      // The current read already covers More; a second continuation would skip a page.
      if (mode !== "refresh") return;
      cancel(previousRequest);
    }
    const request: ReadRequest = { path, controller: new AbortController() };
    const { signal } = request.controller;
    requests.set(path, request);
    const initialPages = pages;
    const previous = pages[path]?.listing;
    let continued = false;
    publish({ ...pages, [path]: { ...pages[path], busy: true, error: undefined } });
    try {
      await waitForReleases(path, signal);
      if (signal.aborted) return;
      const cursor = pages[path]?.cursor;
      continued = mode === "append" && !!cursor;
      let read: { result: FileListing; items: Entry[] } | undefined;
      if (continued) {
        // The page keeps owning a continued token, so an abort here needs no release.
        const result = await list(request, cursor);
        read = { result, items: [...(previous?.entries.items ?? []), ...result.entries.items] };
      } else {
        publish(withoutCursors((key) => key === path));
        await waitForReleases(path, signal);
        if (signal.aborted) return;
        // More without a cursor rebuilds the shown window and reads at least one entry past it.
        const shown = previous?.entries.items.length ?? 0;
        read = await readWindow(request, shown + (mode === "append" ? 1 : 0));
      }
      // Every await may resume after a synchronous cancel from another read's subscriber.
      if (!read || signal.aborted) return;
      const { result, items } = read;
      items.sort(compareEntries);
      const { nextCursor, ...entries } = result.entries;
      const listing = { ...result, entries: { ...entries, items } };
      if (result.path !== path) {
        const initial = initialPages[result.path];
        let replace = pages[result.path] === initial && !requests.has(result.path);
        if (replace) {
          publish(withoutCursors((key) => key === result.path));
          await waitForReleases(result.path, signal);
          if (signal.aborted) return;
          // Decide after the last await: another alias may publish this path while we wait.
          replace = !requests.has(result.path) && pages[result.path]?.listing === initial?.listing;
        }
        if (!replace) {
          release(path, takeReadCursor(request));
          const next = withoutCursors((key) => key === path);
          delete next[path];
          publish(next);
          return listing;
        }
      }
      const next = { ...pages };
      delete next[path];
      // Transfer before publishing: a subscriber may cancel this request synchronously.
      takeReadCursor(request);
      publish({ ...next, [result.path]: { listing, cursor: nextCursor, busy: false } });
      onListed(listing);
      return listing;
    } catch (error) {
      if (signal.aborted) return;
      if (continued && error instanceof ApiError && error.code === "conflict")
        return load(path, "refresh");
      publish({ ...pages, [path]: { ...pages[path], busy: false, error } });
    } finally {
      if (requests.get(path) === request) {
        requests.delete(path);
        if (queued.delete(path) && enabled && !document.hidden) void load(path, "background");
      }
    }
  }

  function setActive(active: boolean) {
    if (enabled === active) return;
    enabled = active;
    if (active) return;
    for (const request of requests.values()) cancel(request);
    requests.clear();
    queued.clear();
    const next = withoutCursors(() => true);
    publish(
      Object.fromEntries(
        Object.entries(next).map(([key, page]) => [key, { ...page, busy: false }]),
      ),
    );
  }

  function forget(path: string) {
    for (const [key, request] of requests)
      if (isWithin(key, path)) {
        cancel(request);
        requests.delete(key);
        queued.delete(key);
      }
    const next = withoutCursors((key) => isWithin(key, path));
    publish(Object.fromEntries(Object.entries(next).filter(([key]) => !isWithin(key, path))));
  }

  return {
    snapshot: () => pages,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    load,
    forget,
    setActive,
  };
}

function compareEntries(a: Entry, b: Entry) {
  return (
    Number(b.kind === "directory") - Number(a.kind === "directory") || a.name.localeCompare(b.name)
  );
}
