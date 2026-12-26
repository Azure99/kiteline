import type { Terminal } from "@xterm/xterm";
import { isAtClippedBottom, listenTerminalScroll, scrollClippedScreen } from "./clipped-screen";

// Keep the xterm grid intact when the pane is shorter than the terminal.
export class KeyboardViewport {
  private container: HTMLElement;
  private frame = 0;
  private active = false;
  private reading = false;
  private shortHistory?: number;
  private subscriptions: { dispose(): void }[];
  private stopScroll: () => void;
  constructor(
    private terminal: Terminal,
    private reportReading: () => void,
  ) {
    this.container = terminal.element!.parentElement!;

    this.subscriptions = [
      terminal.onWriteParsed(() => {
        if (this.shortHistory !== undefined && terminal.buffer.active.baseY > 0) {
          terminal.scrollToLine(this.shortHistory);
          this.shortHistory = undefined;
        }

        this.schedule();
      }),
      terminal.onScroll(this.schedule),
      terminal.onResize(this.schedule),
      terminal.onSelectionChange(() => {
        if (this.active && terminal.hasSelection()) {
          this.startReading();
        }
      }),
      terminal.buffer.onBufferChange(this.followCursor),
    ];

    this.stopScroll = listenTerminalScroll(terminal, this.scroll);
  }

  update(active: boolean) {
    if (active !== this.active) {
      this.active = active;
      this.container.classList.toggle("terminal-keyboard-clipped", active);
      this.reading = false;
      this.shortHistory = undefined;
      if (!active) {
        this.container.scrollTop = 0;
      } else if (this.terminal.hasSelection()) {
        this.startReading();
      }
    }

    this.schedule();
  }

  isReading() {
    return this.active && this.reading;
  }

  followInput(force = false) {
    // A hidden cursor does not locate the controls the user has panned into view.
    if (!force && this.isReading() && !this.terminal.modes.showCursor) {
      return;
    }

    this.followCursor();
  }

  followWheel(event: WheelEvent) {
    if (!this.reading || !this.canScrollLocally()) {
      return;
    }

    if (event.ctrlKey || event.deltaY <= 0) {
      return;
    }

    const { viewportY, baseY } = this.terminal.buffer.active;

    if (viewportY === baseY && isAtClippedBottom(this.container)) {
      this.followCursor();
    }
  }

  private followCursor = () => {
    this.reading = false;
    this.shortHistory = undefined;
    this.schedule();
  };

  private startReading() {
    this.reading = true;
    const buffer = this.terminal.buffer.active;

    if (buffer.type === "normal" && buffer.baseY === 0) {
      this.shortHistory = buffer.viewportY;
    }

    this.reportReading();
  }

  private canScrollLocally() {
    return (
      this.active &&
      this.terminal.buffer.active.type === "normal" &&
      this.terminal.modes.mouseTrackingMode === "none"
    );
  }

  private scroll = (x: number, y: number) => {
    if (!this.canScrollLocally()) {
      return false;
    }

    const moved = scrollClippedScreen(this.terminal, x, y);

    if (moved) {
      this.startReading();
    } else if (this.reading && y > 0) {
      // A swipe can leave the pane at the bottom with output still paused.
      this.reportReading();
    }

    return moved;
  };

  private schedule = () => {
    cancelAnimationFrame(this.frame);

    this.frame = requestAnimationFrame(() => {
      if (!this.active || this.reading || this.terminal.hasSelection()) {
        return;
      }

      const buffer = this.terminal.buffer.active;

      if (buffer.viewportY !== buffer.baseY) {
        return;
      }

      const clip = this.container.getBoundingClientRect();

      if (!clip.width || !clip.height) {
        return;
      }

      const screen = this.terminal.screenElement!.getBoundingClientRect();
      const cell = this.terminal.dimensions!.css.cell.height;
      const top = screen.top + buffer.cursorY * cell;

      if (top + cell > clip.bottom) {
        this.container.scrollTop += top + cell - clip.bottom;
      } else if (top < clip.top) {
        this.container.scrollTop -= clip.top - top;
      }
    });
  };

  dispose() {
    cancelAnimationFrame(this.frame);
    this.subscriptions.forEach((subscription) => subscription.dispose());
    this.stopScroll();
    this.container.classList.remove("terminal-keyboard-clipped");
  }
}
