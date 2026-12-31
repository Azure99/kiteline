import { useSyncExternalStore } from "react";

export const desktopMinWidth: string = "960px";

const query: MediaQueryList = matchMedia(`(min-width: ${desktopMinWidth})`);

function subscribe(listener: () => void) {
  query.addEventListener("change", listener);

  return () => query.removeEventListener("change", listener);
}

export function useMobile() {
  return useSyncExternalStore(subscribe, isMobile);
}

export function isMobile() {
  return !query.matches;
}
