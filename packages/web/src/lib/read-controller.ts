import { confirmConnectionHealth } from "./read-error";
import { classifyReadFailure } from "./read-failure";
import type { BrowserConnectionOpened } from "./browser-connection";

export interface ReadIO {
  signal: AbortSignal;
  readonly recovered: boolean;
  wait(milliseconds: number): Promise<void>;
  commit(receive: () => void): boolean;
  report(error: unknown): Promise<void>;
}

export interface ReadOptions<T = unknown> {
  enabled: boolean;
  visible?: boolean;
  dependencies?: readonly unknown[];
  resource?: object | string;
  read(io: ReadIO): Promise<T>;
  receive?(value: T): void;
  cancelled?(): void;
  recovered?(): void;
  foreground?: "keep" | (() => void);
  initialConnection?: "keep-completed";
  initialResult?: { value: T };
}

export interface ReadSnapshot {
  busy: boolean;
  error?: unknown;
  valid: boolean;
}

export type ReadResource = object | string;

export interface WriteCompletion {
  (): Promise<void>;
  commit(receive: () => void): void;
}

interface ReadHost {
  visible(): boolean;
  subscribe(recovered: (event?: ReadRecoveryEvent) => void, visible: () => void): () => void;
  confirmConnection?(signal: AbortSignal): Promise<boolean>;
}

interface ReadRecoveryEvent extends Event {
  readonly detail?: BrowserConnectionOpened;
}

interface PendingRead {
  controller: AbortController;
  done: Promise<void>;
  retryAfterFirstConnection?: true;
}

interface ConfiguredRead extends Omit<ReadOptions<void>, "read" | "receive" | "initialResult"> {
  read(io: ReadIO): Promise<void>;
  initialResult?(): void;
}

export interface ReadHandle {
  readonly enabled: boolean;
  subscribe(listener: () => void): () => void;
  snapshot(): ReadSnapshot;
  update<T>(options: ReadOptions<T>): void;
  prepareConnectionUpdate<T>(options: ReadOptions<T>): void;
  refresh(): Promise<void>;
  queueRefresh(): void;
  cancel(): void;
  stop(): void;
  idle(): Promise<void>;
  detach(): void;
  dismissError(error: unknown): void;
  beginWrite(): WriteCompletion;
}

export class ReadController {
  private handles = new Set<ControlledRead>();
  private unsubscribe?: () => void;

  constructor(private host: ReadHost) {}

  register<T>(options: ReadOptions<T>): ReadHandle {
    const handle = new ControlledRead(this, configuredRead(options));

    if (options.enabled) {
      handle.update(options);
    }

    return handle;
  }

  restore(handle: ControlledRead): void {
    this.handles.add(handle);
    this.unsubscribe ??= this.host.subscribe(this.recover, this.visibilityChanged);
  }

  remove(handle: ControlledRead): void {
    this.handles.delete(handle);
    if (this.handles.size) {
      return;
    }

    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  visible(): boolean {
    return this.host.visible();
  }

  async notice(error: unknown, signal: AbortSignal): Promise<unknown> {
    const failure = classifyReadFailure(error);

    if (failure.kind === "unavailable") {
      return undefined;
    }

    if (failure.kind === "response") {
      return error;
    }

    const healthy = await this.host.confirmConnection?.(signal);

    return healthy ? error : undefined;
  }

  beginWrite(resource: ReadResource): WriteCompletion {
    for (const handle of this.handles) {
      if (handle.resource === resource) {
        handle.cancelInFlightRead();
      }
    }

    const finish: WriteCompletion = async () => {
      await Promise.all(
        [...this.handles]
          .filter((handle) => handle.resource === resource)
          .map((handle) => handle.rereadAfterWrite()),
      );
    };

    finish.commit = (receive) => {
      for (const handle of this.handles) {
        if (handle.resource === resource) {
          handle.cancelInFlightRead();
        }
      }

      receive();
    };

    return finish;
  }

  private recover = (event?: ReadRecoveryEvent): void => {
    const initial = event?.detail?.initial === true;

    for (const handle of this.handles) {
      handle.prepareConnection({ initial });
    }

    // Revoke every prerequisite before any dependent reader can resume.
    for (const handle of this.handles) {
      handle.resume();
    }
  };

  private visibilityChanged = (): void => {
    if (this.host.visible()) {
      for (const handle of this.handles) {
        handle.resumeVisible();
      }

      return;
    }

    for (const handle of this.handles) {
      handle.suspend();
    }
  };
}

class ControlledRead implements ReadHandle {
  private attached = false;
  private initialized = false;
  private stopped = false;
  private queued = false;
  private recovering = false;
  // Progressive commits can be valid before the complete read succeeds.
  private completedSuccessfully = false;
  private request?: PendingRead;
  private state: ReadSnapshot = { busy: false, valid: false };
  private listeners = new Set<() => void>();

  constructor(
    private owner: ReadController,
    private options: ConfiguredRead,
  ) {}

  get enabled(): boolean {
    return this.options.enabled;
  }

  get resource(): ReadResource {
    return this.options.resource ?? this;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);

    return () => this.listeners.delete(listener);
  };

  snapshot = (): ReadSnapshot => this.state;

  update<T>(options: ReadOptions<T>): void {
    const nextRead = this.updateConfiguration(options, "clear-on-input-change");

    if (nextRead === "resume") {
      this.resume();
    }
  }

  prepareConnectionUpdate<T>(options: ReadOptions<T>): void {
    this.updateConfiguration(options, "preserve");
  }

  private updateConfiguration<T>(
    options: ReadOptions<T>,
    errorHandling: "clear-on-input-change" | "preserve",
  ): "resume" | "wait" {
    const previous = this.options;

    this.options = configuredRead(options);
    const attaching = !this.attached;

    if (attaching) {
      this.attached = true;
      this.owner.restore(this);
    }

    if (!this.initialized) {
      this.initialized = true;
      this.stopped = false;
      this.queued = options.enabled;
      if (options.enabled && options.initialResult !== undefined) {
        this.queued = false;
        this.options.initialResult?.();
        this.completedSuccessfully = true;
        this.publish({ ...this.state, valid: true });

        return "wait";
      }

      return "resume";
    }

    const inputChanged =
      attaching ||
      previous.resource !== options.resource ||
      !sameInputs(previous.dependencies, options.dependencies);

    const enabledChanged = previous.enabled !== options.enabled;

    if (inputChanged || enabledChanged) {
      this.stopped = false;
      this.queued = options.enabled;
      this.completedSuccessfully = false;
      this.cancelRequest(previous.cancelled);

      this.publish({
        ...this.state,
        valid: false,
        error:
          inputChanged && errorHandling === "clear-on-input-change" ? undefined : this.state.error,
      });

      return "resume";
    }

    const visibilityChanged = (previous.visible !== false) !== (options.visible !== false);

    if (visibilityChanged) {
      if (options.visible === false) {
        this.suspend();
      } else {
        return "resume";
      }
    }

    return "wait";
  }

  beginWrite(): WriteCompletion {
    return this.owner.beginWrite(this.resource);
  }

  cancelInFlightRead(): void {
    if (this.request) {
      this.cancelRequest();
    }
  }

  dismissError(error: unknown): void {
    if (this.state.error === error) {
      this.publish({ ...this.state, error: undefined });
    }
  }

  private publish(state: ReadSnapshot): void {
    if (
      state.busy === this.state.busy &&
      state.valid === this.state.valid &&
      state.error === this.state.error
    ) {
      return;
    }

    this.state = state;
    for (const listener of this.listeners) {
      listener();
    }
  }

  private available(): boolean {
    return (
      this.attached &&
      !this.stopped &&
      this.options.enabled === true &&
      this.options.visible !== false &&
      this.owner.visible()
    );
  }

  refresh = async (): Promise<void> => {
    this.stopped = false;
    this.queued = true;
    if (this.request) {
      this.cancelRequest();
    }

    this.resume();
    await this.idle();
  };

  async rereadAfterWrite(): Promise<void> {
    if (this.stopped || !this.options.enabled) {
      return;
    }

    this.queued = true;
    if (this.request) {
      this.cancelRequest();
    }

    this.resume();
    await this.idle();
  }

  queueRefresh = (): void => {
    this.queued = true;
    this.resume();
  };

  async idle(): Promise<void> {
    while (this.request) {
      await this.request.done;
    }
  }

  resume(): void {
    if (!this.queued || this.request || !this.available()) {
      return;
    }

    this.queued = false;
    const controller = new AbortController();
    const pending: PendingRead = { controller, done: Promise.resolve() };

    this.request = pending;
    pending.done = this.execute(pending);
  }

  private async execute(pending: PendingRead): Promise<void> {
    const { signal } = pending.controller;
    const options = this.options;
    const recovered = this.recovering;

    this.recovering = false;
    this.publish({ ...this.state, busy: true });
    const current = (): boolean => this.request === pending && !signal.aborted;
    let reportedFailure = false;

    const report = async (error: unknown): Promise<void> => {
      if (!current()) {
        return;
      }

      reportedFailure = true;
      const notice = await this.owner.notice(error, signal);

      if (current() && notice !== undefined) {
        this.publish({ ...this.state, error: notice });
      }
    };

    let abort!: () => void;

    const cancelled = new Promise<void>((resolve) => {
      abort = resolve;
      signal.addEventListener("abort", abort, { once: true });
    });

    const run = async (): Promise<void> => {
      try {
        await options.read({
          signal,
          recovered,
          wait: (milliseconds) => waitForRead(milliseconds, signal),
          commit: (receive) => {
            if (!current()) {
              return false;
            }

            receive();
            if (current()) {
              this.publish({ ...this.state, valid: true });
            }

            return current();
          },
          report,
        });

        if (!current()) {
          return;
        }

        this.completedSuccessfully = !reportedFailure;

        this.publish({
          ...this.state,
          valid: true,
          error: reportedFailure ? this.state.error : undefined,
        });
      } catch (error) {
        await report(error);
      }
    };

    try {
      await Promise.race([run(), cancelled]);
    } finally {
      signal.removeEventListener("abort", abort);
      if (this.request === pending) {
        this.request = undefined;
        this.publish({ ...this.state, busy: false });

        const refillInitial =
          pending.retryAfterFirstConnection &&
          !this.completedSuccessfully &&
          this.state.error === undefined;

        if (refillInitial) {
          this.prepareRecovery();
        }

        this.resume();
      }
    }
  }

  private cancelRequest(cancelled: (() => void) | null | undefined = this.options.cancelled): void {
    const request = this.request;

    this.request = undefined;
    request?.controller.abort();
    cancelled?.();
    this.publish({ ...this.state, busy: false });
  }

  cancel(): void {
    this.completedSuccessfully = false;
    this.cancelRequest();
    this.publish({ ...this.state, valid: false });
  }

  stop(): void {
    this.stopped = true;
    this.queued = false;
    this.cancel();
  }

  suspend(): void {
    if (this.request) {
      this.queued = true;
      this.cancelRequest();
    }
  }

  resumeVisible(): void {
    if (this.stopped || !this.options.enabled || this.options.visible === false) {
      return;
    }

    const foreground = this.options.foreground;

    if (typeof foreground === "function") {
      foreground();
    } else if (foreground !== "keep") {
      this.queued = true;
    }

    this.resume();
  }

  prepareRecovery(): void {
    this.queued = this.options.enabled === true && !this.stopped;
    this.recovering = true;
    this.cancel();
    this.options.recovered?.();
  }

  prepareConnection({ initial }: { initial: boolean }): void {
    if (initial && this.options.initialConnection === "keep-completed") {
      if (this.completedSuccessfully || this.state.error !== undefined) {
        return;
      }

      if (this.request) {
        this.request.retryAfterFirstConnection = true;

        return;
      }
    }

    this.prepareRecovery();
  }

  // React effect cleanup detaches; its next setup updates and reattaches the same handle.
  detach(): void {
    this.attached = false;
    this.stop();
    this.owner.remove(this);
  }
}

function configuredRead<T>(options: ReadOptions<T>): ConfiguredRead {
  return {
    ...options,
    initialResult: options.initialResult
      ? () => options.receive?.(options.initialResult!.value)
      : undefined,
    read: async (io) => {
      const value = await options.read(io);

      io.commit(() => options.receive?.(value));
    },
  };
}

function sameInputs(left: readonly unknown[] = [], right: readonly unknown[] = []): boolean {
  return (
    left.length === right.length && left.every((value, index) => Object.is(value, right[index]))
  );
}

async function waitForRead(milliseconds: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort!: () => void;

  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(resolve, milliseconds);
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

export const readController = new ReadController({
  visible: () => !document.hidden,
  subscribe: (recovered, visible) => {
    window.addEventListener("kiteline:connected", recovered);
    document.addEventListener("visibilitychange", visible);

    return () => {
      window.removeEventListener("kiteline:connected", recovered);
      document.removeEventListener("visibilitychange", visible);
    };
  },
  confirmConnection: confirmConnectionHealth,
});
