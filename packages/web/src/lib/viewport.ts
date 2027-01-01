import { isMobile } from "./use-mobile";
import { canHover } from "./use-can-hover";

interface KeyboardGeometry extends EventTarget {
  readonly boundingRect: DOMRectReadOnly;
  show(): void;
}

export const virtualKeyboard = (navigator as Navigator & { virtualKeyboard?: KeyboardGeometry })
  .virtualKeyboard;

const keyboardHeightThreshold: number = 100;

// Two rows of auxiliary keys, terminal padding and one line at the mobile default.
const minimumHeightForBothKeyRows: number = 90;

let keyboardOpen = false;

export const isKeyboardOpen = () => keyboardOpen;

// Workbench owns these listeners; terminal displays read the same keyboard-height decision.
export function trackViewport() {
  const viewport = window.visualViewport;
  const keyboard = virtualKeyboard;
  let width = viewport?.width ?? window.innerWidth;
  let scale = viewport?.scale ?? 1;
  const fullscreen: boolean = !!document.fullscreenElement;
  let fullHeight = viewport?.height ?? window.innerHeight;
  const fullHeights = new Map([[fullscreen, { width, scale, height: fullHeight }]]);
  let visibleHeight = fullHeight;
  let revealFrame = 0;

  const resize = () => {
    const nextWidth = viewport?.width ?? window.innerWidth;
    const nextScale = viewport?.scale ?? 1;
    const top = viewport?.offsetTop ?? 0;
    let height = viewport?.height ?? window.innerHeight;
    const rect = keyboard?.boundingRect;

    const occluded =
      !!rect && rect.height > 0 && rect.width > 0 && rect.bottom > top && rect.top < top + height;

    if (occluded) {
      height = Math.max(0, Math.min(top + height, rect.top) - top);
    }

    const focused = document.activeElement;

    const editing =
      focused instanceof HTMLTextAreaElement ||
      focused instanceof HTMLInputElement ||
      (focused instanceof HTMLElement && focused.isContentEditable);

    const nextFullscreen = !!document.fullscreenElement;
    const known = fullHeights.get(nextFullscreen);

    const knownHeight =
      known && Math.abs(known.width - nextWidth) <= 1 && known.scale === nextScale
        ? known.height
        : undefined;

    const changedAxis = Math.abs(width - nextWidth) > 1 || scale !== nextScale;

    if (knownHeight !== undefined) {
      fullHeight = knownHeight;
    } else if (changedAxis) {
      // After a turn the visual viewport can already exclude the keyboard.
      fullHeight = nextScale === 1 ? document.documentElement.clientHeight : height;
    }

    // Narrow desktop windows can also shrink with an input focused, even on touch laptops.
    const softKeyboard = isMobile() && !canHover();

    // Android can turn directly to an empty layout viewport with the keyboard up.
    const compact: boolean = nextScale === 1 && height < minimumHeightForBothKeyRows;
    const reduced: boolean = compact || fullHeight - height > keyboardHeightThreshold;

    keyboardOpen = softKeyboard && (occluded || ((keyboardOpen || editing) && reduced));

    // The address bar can retract before the fullscreen event reaches the page.
    if (
      !keyboardOpen &&
      !editing &&
      (nextFullscreen || !document.querySelector("[data-terminal-focus]"))
    ) {
      fullHeight = height;
      fullHeights.set(nextFullscreen, { width: nextWidth, scale: nextScale, height });
    } else {
      fullHeight = knownHeight ?? Math.max(fullHeight, height);
    }

    width = nextWidth;
    scale = nextScale;

    if (keyboardOpen) {
      document.documentElement.setAttribute("data-keyboard-open", compact ? "compact" : "");
    } else {
      document.documentElement.removeAttribute("data-keyboard-open");
    }

    document.documentElement.style.setProperty("--app-height", `${height}px`);
    document.documentElement.style.setProperty("--app-top", `${top}px`);

    // Pinch shrink does not mean the shell has moved above the bottom safe area.
    document.documentElement.style.setProperty(
      "--app-viewport-unzoomed",
      nextScale === 1 ? "1" : "0",
    );

    window.dispatchEvent(new Event("kiteline:viewport"));
    if (
      height < visibleHeight &&
      (focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement) &&
      !focused.closest(".xterm")
    ) {
      cancelAnimationFrame(revealFrame);

      revealFrame = requestAnimationFrame(() => {
        if (document.activeElement === focused) {
          focused.scrollIntoView({ block: "nearest" });
        }
      });
    }

    visibleHeight = height;
  };

  resize();
  viewport?.addEventListener("resize", resize);
  viewport?.addEventListener("scroll", resize);
  keyboard?.addEventListener("geometrychange", resize);
  window.addEventListener("resize", resize);
  document.addEventListener("focusin", resize);
  document.addEventListener("fullscreenchange", resize);

  return () => {
    cancelAnimationFrame(revealFrame);
    viewport?.removeEventListener("resize", resize);
    viewport?.removeEventListener("scroll", resize);
    keyboard?.removeEventListener("geometrychange", resize);
    window.removeEventListener("resize", resize);
    document.removeEventListener("focusin", resize);
    document.removeEventListener("fullscreenchange", resize);
    document.documentElement.removeAttribute("data-keyboard-open");
    keyboardOpen = false;
  };
}
