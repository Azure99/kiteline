import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { FileListing } from "@kiteline/shared/protocol";
import { createDirectoryPages } from "./directory-pages";

export type { DirectoryPage, DirectoryReadMode } from "./directory-pages";

export function useFileBrowser(
  deviceId: string,
  workspaceId: string,
  active: boolean,
  onListed: (listing: FileListing) => void,
) {
  const listed = useRef(onListed);
  listed.current = onListed;
  const store = useMemo(
    () =>
      createDirectoryPages({
        deviceId,
        workspaceId,
        onListed: (listing) => listed.current(listing),
      }),
    [deviceId, workspaceId],
  );
  const pages = useSyncExternalStore(store.subscribe, store.snapshot);
  useEffect(() => {
    store.setActive(active);
    return () => store.setActive(false);
  }, [store, active]);
  return { pages, load: store.load, forget: store.forget };
}
