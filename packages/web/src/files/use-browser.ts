import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { FileListing } from "@kiteline/shared/protocol";
import { createDirectoryPages, type DirectoryPage } from "./directory-pages";

export type { DirectoryPage, DirectoryReadMode } from "./directory-pages";

export function useFileBrowser(
  deviceId: string,
  workspaceId: string,
  onListed: ((listing: FileListing) => void) | undefined,
  onResolved: (requested: string, actual: string) => void,
): {
  pages: Record<string, DirectoryPage>;
  load: ReturnType<typeof createDirectoryPages>["load"];
  forget: ReturnType<typeof createDirectoryPages>["forget"];
  source: ReturnType<typeof createDirectoryPages>;
} {
  const listed = useRef(onListed);

  listed.current = onListed;
  const resolved = useRef(onResolved);

  resolved.current = onResolved;

  const store = useMemo(
    () =>
      createDirectoryPages({
        deviceId,
        workspaceId,
        onListed: (listing) => listed.current?.(listing),
        onResolved: (requested, actual) => resolved.current(requested, actual),
      }),
    [deviceId, workspaceId],
  );

  const pages = useSyncExternalStore(store.subscribe, store.snapshot);

  useEffect(() => () => store.dispose(), [store]);

  return { pages, load: store.load, forget: store.forget, source: store };
}
