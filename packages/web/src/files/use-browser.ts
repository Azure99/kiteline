import { useCallback, useEffect, useRef, useState } from "react";
import type { Entry, FileListing } from "@kiteline/shared/protocol";
import { ApiError } from "../lib/api";
import { cursorRpc, releaseCursor } from "../lib/cursors";
import { isWithin } from "./paths";

export interface DirectoryPage {
  listing?: FileListing;
  cursor?: string;
  busy: boolean;
  error?: unknown;
}
export type DirectoryReadMode = "refresh" | "append" | "background";

export function useFileBrowser(
  deviceId: string,
  workspaceId: string,
  active: boolean,
  onListed: (listing: FileListing) => void,
) {
  const [pages, setPages] = useState<Record<string, DirectoryPage>>({});
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  const requests = useRef(new Map<string, AbortController>());
  const queued = useRef(new Set<string>());
  const releases = useRef(new Map<string, Promise<void>>());
  const enabled = useRef(active);
  enabled.current = active;
  const releasePageCursor = useCallback(
    (path: string) => {
      const pending = releases.current.get(path);
      if (pending) return pending;
      const page = pagesRef.current[path];
      const cursor = page?.cursor;
      if (!cursor) return;
      // A forgotten page must still wait for its pending release before reading again.
      const release = releaseCursor(deviceId, "directory", cursor)
        .then(() => {
          const current = pagesRef.current[path];
          if (current?.cursor !== cursor) return;
          pagesRef.current = { ...pagesRef.current, [path]: { ...current, cursor: undefined } };
          setPages(pagesRef.current);
        })
        .finally(() => {
          if (releases.current.get(path) === release) releases.current.delete(path);
        });
      releases.current.set(path, release);
      return release;
    },
    [deviceId],
  );
  const load = useCallback(
    async (path: string, mode: DirectoryReadMode): Promise<FileListing | undefined> => {
      // Writes and operation events while inactive are covered by the next activation refresh.
      if (!enabled.current) return;
      if (mode === "background" && requests.current.has(path)) {
        queued.current.add(path);
        return;
      }
      requests.current.get(path)?.abort();
      const controller = new AbortController();
      requests.current.set(path, controller);
      const initialPages = pagesRef.current;
      const previous = initialPages[path]?.listing;
      let cursor: string | undefined;
      pagesRef.current = {
        ...initialPages,
        [path]: { ...initialPages[path], busy: true, error: undefined },
      };
      setPages(pagesRef.current);
      try {
        await releases.current.get(path);
        cursor = pagesRef.current[path]?.cursor;
        const append = mode === "append" && !!cursor;
        const minimum =
          (previous?.entries.items.length ?? 0) + (mode === "append" && !cursor ? 1 : 0);
        if (!append) await releasePageCursor(path);
        let result = await cursorRpc(
          deviceId,
          "files.list",
          {
            workspaceId,
            path,
            cursor: append ? cursor : undefined,
          },
          controller.signal,
        );
        if (controller.signal.aborted) {
          void releaseCursor(deviceId, "directory", result.entries.nextCursor);
          return;
        }
        const refreshed = [...result.entries.items];
        while (!append && refreshed.length < minimum && result.entries.nextCursor) {
          result = await cursorRpc(
            deviceId,
            "files.list",
            {
              workspaceId,
              path,
              cursor: result.entries.nextCursor,
            },
            controller.signal,
          );
          if (controller.signal.aborted) {
            void releaseCursor(deviceId, "directory", result.entries.nextCursor);
            return;
          }
          refreshed.push(...result.entries.items);
        }
        const items =
          append && previous ? [...previous.entries.items, ...result.entries.items] : refreshed;
        items.sort(compareEntries);
        const { nextCursor, ...entries } = result.entries;
        const listing = { ...result, entries: { ...entries, items } };
        if (result.path !== path) {
          const current = pagesRef.current[result.path];
          if (current !== initialPages[result.path]) {
            void releaseCursor(deviceId, "directory", result.entries.nextCursor);
            const next = { ...pagesRef.current };
            delete next[path];
            pagesRef.current = next;
            setPages(next);
            return listing;
          }
          await releasePageCursor(result.path);
          if (controller.signal.aborted) {
            void releaseCursor(deviceId, "directory", nextCursor);
            return;
          }
        }
        const next = { ...pagesRef.current };
        delete next[path];
        pagesRef.current = { ...next, [result.path]: { listing, cursor: nextCursor, busy: false } };
        setPages(pagesRef.current);
        onListed(listing);
        return listing;
      } catch (error) {
        if (!controller.signal.aborted) {
          const page = pagesRef.current[path]!;
          if (
            mode === "append" &&
            cursor &&
            error instanceof ApiError &&
            error.code === "conflict"
          ) {
            await releasePageCursor(path);
            return load(path, "refresh");
          }
          pagesRef.current = { ...pagesRef.current, [path]: { ...page, busy: false, error } };
          setPages(pagesRef.current);
        }
      } finally {
        if (requests.current.get(path) === controller) {
          requests.current.delete(path);
          if (queued.current.delete(path) && enabled.current && !document.hidden)
            void load(path, "background");
        }
      }
    },
    [deviceId, workspaceId, onListed, releasePageCursor],
  );
  useEffect(() => {
    enabled.current = active;
    if (!active) return;
    const pending = requests.current,
      waiting = queued.current;
    return () => {
      enabled.current = false;
      for (const request of pending.values()) request.abort();
      for (const path of Object.keys(pagesRef.current)) void releasePageCursor(path);
      pending.clear();
      waiting.clear();
    };
  }, [active, releasePageCursor]);
  function forget(path: string) {
    for (const [key, request] of requests.current)
      if (isWithin(key, path)) {
        request.abort();
        requests.current.delete(key);
      }
    for (const key of Object.keys(pagesRef.current))
      if (isWithin(key, path)) {
        queued.current.delete(key);
        void releasePageCursor(key);
      }
    pagesRef.current = Object.fromEntries(
      Object.entries(pagesRef.current).filter(([key]) => !isWithin(key, path)),
    );
    setPages(pagesRef.current);
  }
  return { pages, load, forget };
}
function compareEntries(a: Entry, b: Entry) {
  return (
    Number(b.kind === "directory") - Number(a.kind === "directory") || a.name.localeCompare(b.name)
  );
}
