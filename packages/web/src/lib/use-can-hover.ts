import { useSyncExternalStore } from "react";

const query = matchMedia("(any-hover: hover)");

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
