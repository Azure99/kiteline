import type { Terminal } from "@xterm/xterm";

// Inactive tabs have no layout when the program exits. Reveal once, without
// taking over scrolling again when the user returns or resizes.
export function onFirstLayout(element: HTMLElement, reveal: () => void): () => void {
  const observer = new ResizeObserver(() => {
    if (element.clientWidth && element.clientHeight) {
      observer.disconnect();
      reveal();
    }
  });

  observer.observe(element);

  return () => observer.disconnect();
}

export function revealFinalRow(terminal: Terminal): void {
  const buffer = terminal.buffer.active;

  if (buffer.viewportY < buffer.baseY) {
    return;
  }

  const container = terminal.element!.parentElement!;
  const screen = terminal.screenElement!;
  const cellHeight: number = terminal.dimensions!.css.cell.height;

  // The exit notice shrinks the viewport. Blank rows below short output must
  // not push the first line out of sight.
  for (let row = terminal.rows - 1; row >= 0; row--) {
    if (buffer.getLine(buffer.baseY + row)?.translateToString(true)) {
      const bottom = screen.getBoundingClientRect().top + (row + 1) * cellHeight;

      const clip =
        container.getBoundingClientRect().top + container.clientTop + container.clientHeight;

      if (bottom > clip) {
        container.scrollTop += Math.ceil(bottom - clip);
      }

      return;
    }
  }
}

export function revealTerminalSelection(terminal: Terminal) {
  const container = terminal.element!.parentElement!;

  if (
    !container.classList.contains("terminal-readonly") &&
    !container.classList.contains("terminal-keyboard-clipped")
  ) {
    return;
  }

  const selection = terminal.getSelectionPosition();

  if (!selection) {
    return;
  }

  const clip = container.getBoundingClientRect();
  const clipTop = clip.top + container.clientTop;
  const clipLeft = clip.left + container.clientLeft;
  const clipBottom = clipTop + container.clientHeight;
  const clipRight = clipLeft + container.clientWidth;
  const screen = terminal.screenElement!.getBoundingClientRect();
  const cell = terminal.dimensions!.css.cell;
  const top = screen.top + (selection.start.y - terminal.buffer.active.viewportY) * cell.height;
  const left = screen.left + selection.start.x * cell.width;

  if (top + cell.height > clipBottom) {
    container.scrollTop += top + cell.height - clipBottom;
  } else if (top < clipTop) {
    container.scrollTop -= clipTop - top;
  }

  if (left + cell.width > clipRight) {
    container.scrollLeft += left + cell.width - clipRight;
  } else if (left < clipLeft) {
    container.scrollLeft -= clipLeft - left;
  }
}

export function scrollTerminalLines(terminal: Terminal, lines: number) {
  const container = terminal.element!.parentElement!;

  if (
    !(
      container.classList.contains("terminal-readonly") ||
      container.classList.contains("terminal-keyboard-clipped")
    ) ||
    !scrollClippedScreen(terminal, 0, lines * terminal.dimensions!.css.cell.height)
  ) {
    terminal.scrollLines(lines);
  }
}

export function scrollClippedScreen(terminal: Terminal, x: number, y: number) {
  const container = terminal.element!.parentElement!;
  const { viewportY, baseY } = terminal.buffer.active;
  const left = container.scrollLeft;

  container.scrollLeft += x;
  if (container.classList.contains("terminal-keyboard-clipped") && y < 0 && viewportY > 0) {
    return false;
  }

  if (y > 0 && viewportY < baseY) {
    return false;
  }

  const top = container.scrollTop;

  container.scrollTop += y;

  return container.scrollTop !== top || (y === 0 && container.scrollLeft !== left);
}

export function isAtClippedBottom(container: HTMLElement): boolean {
  // scrollTop can be fractional while both heights are rounded to whole pixels.
  const roundingTolerance = 1;

  return container.scrollTop + container.clientHeight >= container.scrollHeight - roundingTolerance;
}

export function listenTerminalScroll(
  terminal: Terminal,
  scroll: (x: number, y: number) => boolean,
) {
  const container = terminal.element!.parentElement!;
  const screen = terminal.screenElement!;

  const wheel = (event: WheelEvent) => {
    if (event.ctrlKey) {
      return;
    }

    let unit: number;

    if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) {
      unit = terminal.dimensions!.css.cell.height;
    } else if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
      unit = container.clientHeight;
    } else {
      unit = 1;
    }

    if (!scroll(event.deltaX * unit, event.deltaY * unit)) {
      return;
    }

    event.preventDefault();
    event.stopImmediatePropagation();
  };

  const gesture = (event: Event) => {
    const change = event as Event & { translationX: number; translationY: number };

    if (!scroll(-change.translationX, -change.translationY)) {
      return;
    }

    event.preventDefault();
    event.stopImmediatePropagation();
  };

  screen.addEventListener("wheel", wheel, { capture: true, passive: false });
  screen.addEventListener("-xterm-gesturechange", gesture, true);

  return () => {
    screen.removeEventListener("wheel", wheel, true);
    screen.removeEventListener("-xterm-gesturechange", gesture, true);
  };
}

// A retained read-only screen keeps its original grid. Scroll the clipped rows locally,
// then use xterm's own viewport for older history, without resizing its buffer.
export function retainReadonlyViewport(terminal: Terminal) {
  const container = terminal.element!.parentElement!;

  container.classList.add("terminal-readonly");
  const stop = listenTerminalScroll(terminal, (x, y) => scrollClippedScreen(terminal, x, y));

  return () => {
    stop();
    container.classList.remove("terminal-readonly");
  };
}
