import { useSyncExternalStore } from "react";
import { desktopMinWidth } from "./use-mobile";

const query: MediaQueryList = matchMedia(
  `(width < ${desktopMinWidth}) and (hover: hover) and (pointer: fine),
   (width >= ${desktopMinWidth}) and (any-hover: hover)`,
);

export function canHover(): boolean {
  return query.matches;
}

function subscribe(listener: () => void): () => void {
  query.addEventListener("change", listener);

  return () => query.removeEventListener("change", listener);
}

export function useCanHover(): boolean {
  return useSyncExternalStore(subscribe, canHover);
}

function updateHoverStyles(): void {
  document.documentElement.toggleAttribute("data-can-hover", canHover());
}

export function trackHoverStyles(): void {
  updateHoverStyles();
  subscribe(updateHoverStyles);
}
