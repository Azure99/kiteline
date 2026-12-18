import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import {
  readController,
  type ReadHandle,
  type ReadOptions,
  type ReadSnapshot,
} from "./read-controller";

export interface ReadRegistration {
  register<T>(options: ReadOptions<T>): ReadHandle;
  update<T>(handle: ReadHandle, options: ReadOptions<T>): void;
  dispose(handle: ReadHandle): void;
}

const defaultRegistration: ReadRegistration = {
  register: (options) => readController.register(options),
  update: (handle, options) => handle.update(options),
  dispose: (handle) => handle.detach(),
};

export function useRead<T>(
  options: ReadOptions<T>,
  registration: ReadRegistration = defaultRegistration,
): ReadSnapshot & {
  handle: ReadHandle;
  refresh(): Promise<void>;
} {
  const latest = useRef(options);

  latest.current = options;

  const handle = useMemo(
    () => registration.register({ ...latest.current, enabled: false }),
    [registration],
  );

  useLayoutEffect(() => registration.update(handle, options));
  useLayoutEffect(() => () => registration.dispose(handle), [handle, registration]);
  const state = useSyncExternalStore(handle.subscribe, handle.snapshot);

  return { ...state, handle, refresh: handle.refresh };
}
