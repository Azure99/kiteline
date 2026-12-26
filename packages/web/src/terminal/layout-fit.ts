import type { TerminalDisplay } from "./display";

const settleMs: number = 200;

// Each SplitPanes owns one timer. A change in any pane can leave a sibling at another client's size.
export class TerminalLayoutFit {
  private readonly displays = new Set<TerminalDisplay>();
  private timer?: ReturnType<typeof setTimeout>;
  private resumeAt = 0;

  watch(display: TerminalDisplay): () => void {
    this.displays.add(display);
    document.addEventListener("visibilitychange", this.visibilityChanged);

    return () => {
      this.displays.delete(display);
      if (!this.displays.size) {
        document.removeEventListener("visibilitychange", this.visibilityChanged);
        clearTimeout(this.timer);
        this.timer = undefined;
      }
    };
  }

  get pending(): boolean {
    return this.timer !== undefined;
  }

  schedule(): void {
    if (document.hidden || performance.now() < this.resumeAt) {
      return;
    }

    clearTimeout(this.timer);
    this.timer = setTimeout(this.fitVisible, settleMs);
  }

  private fitVisible = (): void => {
    for (const display of this.displays) {
      display.takeOver();
    }

    clearTimeout(this.timer);
    this.timer = undefined;
  };

  private visibilityChanged = (): void => {
    if (!document.hidden) {
      // The browser can defer layout of a background window until its first visible frames.
      this.resumeAt = performance.now() + settleMs;
    } else if (this.pending) {
      // A throttled timer could otherwise take the size back from another device much later.
      this.fitVisible();
    }
  };
}
