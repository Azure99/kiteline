import { watchWorkspaceChanges } from "../lib/workspace-refresh";
import type { ReadHandle } from "../lib/read-controller";

const minimumAutomaticInterval = 1_000;

interface ReadTiming {
  finishedAt: number;
  duration: number;
}

export class GitAutomaticRefresh {
  private lastRead?: ReadTiming;
  private currentRead?: { startedAt: number };
  private timer?: ReturnType<typeof setTimeout>;
  private pending = false;

  constructor(private invalidate: () => void) {}

  readStarted(): () => void {
    this.cancelPending();
    const read = { startedAt: performance.now() };

    this.currentRead = read;

    return () => {
      if (this.currentRead !== read) {
        return;
      }

      const finishedAt = performance.now();

      this.lastRead = { finishedAt, duration: finishedAt - read.startedAt };
      this.currentRead = undefined;
      if (this.pending) {
        this.schedule();
      }
    };
  }

  request = (): void => {
    this.pending = true;
    this.schedule();
  };

  private schedule(): void {
    if (this.currentRead || this.timer !== undefined) {
      return;
    }

    let delay = 0;

    if (this.lastRead) {
      const interval = Math.max(minimumAutomaticInterval, this.lastRead.duration);

      delay = Math.max(0, this.lastRead.finishedAt + interval - performance.now());
    }

    if (!delay) {
      this.pending = false;
      this.invalidate();

      return;
    }

    // Browser timers truncate fractional millisecond delays.
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pending = false;
      this.invalidate();
    }, Math.ceil(delay));
  }

  cancelPending(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = false;
  }
}

export class GitReadRefresh {
  private reader?: ReadHandle;
  private automatic = new GitAutomaticRefresh(() => this.reader?.queueRefresh());
  private stopWatching?: () => void;

  constructor(
    private deviceId: string,
    private workspaceId: string,
  ) {}

  attach(reader: ReadHandle): () => void {
    this.reader = reader;
    const unsubscribe = reader.subscribe(() => this.synchronizeWatching());

    this.synchronizeWatching();

    return () => {
      unsubscribe();
      this.stopWatching?.();
      this.stopWatching = undefined;
      this.automatic.cancelPending();
      this.reader = undefined;
    };
  }

  private synchronizeWatching(): void {
    if (this.reader?.enabled) {
      this.stopWatching ??= watchWorkspaceChanges({
        deviceId: this.deviceId,
        workspaceId: this.workspaceId,
        invalidate: this.request,
      });

      return;
    }

    this.stopWatching?.();
    this.stopWatching = undefined;
    this.automatic.cancelPending();
  }

  request = (): void => {
    if (this.reader?.enabled) {
      this.automatic.request();
    }
  };

  cancelled = (): void => {
    // Restart the watcher to discard its debounce and periodic phase with the cancelled read.
    this.stopWatching?.();
    this.stopWatching = undefined;
    this.automatic.cancelPending();
    this.synchronizeWatching();
  };

  readStarted(): () => void {
    return this.automatic.readStarted();
  }

  cancelPending(): void {
    this.automatic.cancelPending();
  }
}
