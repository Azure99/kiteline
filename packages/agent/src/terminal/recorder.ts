import { limits, type Reply, type RpcResult } from "@kiteline/shared/protocol";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { finished } from "node:stream/promises";
import type { Readable, Writable } from "node:stream";
import { AppError, OperationError, asError } from "@kiteline/shared/protocol";
import {
  recorderShutdown,
  type CreateTerminal,
  type InputDecision,
  type RecorderCall,
  type RecorderConfig,
  type RecorderInput,
  type RecorderMessage,
  type RecorderRequest,
  type TerminalIdentity,
} from "@kiteline/shared/protocol/ipc";
import { JsonWriter, readLines } from "@kiteline/shared/protocol/stdio";
import { internalNodeEnvironment } from "@kiteline/shared/terminal/node";
import { spawnJob, type JobChild } from "@kiteline/shared/windows/job";
import { waitForGroup } from "../process-group.js";

export const recorderEntry = resolve(
  import.meta.dirname,
  "../../../terminal-recorder/dist/main.js",
);

interface InputResults {
  "session.send": RpcResult<"sessions.send">;
  "session.resize": RpcResult<"sessions.resize">;
  redraw: void;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  readOnly: boolean;
  onInputReady?: () => void;
  onReply?: (reply: Reply) => void;
  onRecorderExit?: () => void;
}

export interface ReplyObserver {
  onSubmitted?: () => void;
  onReply: (reply: Reply) => void;
  onRecorderExit?: () => void;
  afterTimeout?: {
    until: Promise<unknown>;
    onReply: (reply: Reply) => void;
  };
}

interface CallOptions {
  id?: string;
  observer?: ReplyObserver & { onTimeout?: () => Promise<void> };
  onInputReady?: () => void;
}

interface Instance {
  ready: Promise<void>;
  done: Promise<void>;
  finish: () => void;
  finished: boolean;
  stopping: boolean;
  closing?: Promise<void>;
  child?: ChildProcessWithoutNullStreams;
  job?: JobChild;
  writer?: JsonWriter;
  pending: Map<string, Pending>;
  failure?: string;
}

export interface Creation {
  result: Promise<TerminalIdentity>;
  cancel: () => Promise<void>;
}

interface RecorderEvents {
  message(message: RecorderMessage): void;
  exit(reason: string): void;
}

export class Recorder {
  private instance?: Instance;
  private closing?: Promise<void>;
  constructor(
    private config: RecorderConfig,
    private readonly events: RecorderEvents,
  ) {}

  get available() {
    return !!this.instance?.writer && !this.instance.stopping;
  }

  get pid() {
    return this.instance?.job?.pid ?? this.instance?.child?.pid;
  }

  private async ensure(): Promise<Instance> {
    if (this.closing) {
      throw new AppError("cancelled", "Terminal recorder is closing");
    }

    if (this.instance?.stopping) {
      await this.instance.done;

      return this.ensure();
    }

    if (!this.instance) {
      let finish!: () => void;

      const instance: Instance = {
        ready: Promise.resolve(),
        done: new Promise<void>((resolve) => (finish = resolve)),
        finish,
        finished: false,
        stopping: false,
        pending: new Map(),
      };

      this.instance = instance;

      instance.ready = this.launch(instance).catch((error: unknown) => {
        instance.failure = asError(error).message;
        this.exited(instance);
        throw error;
      });
    }

    const instance = this.instance;

    await instance.ready;
    if (instance.stopping) {
      throw new AppError("recording_unavailable", "Terminal recorder exited");
    }

    return instance;
  }

  private async launch(instance: Instance): Promise<void> {
    const args = [recorderEntry, "--agent", JSON.stringify(this.config)];
    let stdin: Writable;
    let stdout: Readable;
    let stderr: Readable;
    let exited: Promise<{ code: number | null | undefined; signal?: NodeJS.Signals | null }>;
    let stopProcessGroup: () => Promise<void>;

    if (process.platform === "win32") {
      // The agent closes stdin after handling Ctrl+C. A shared console would kill the recorder first.
      const job = await spawnJob(process.execPath, args, {
        env: internalNodeEnvironment(),
        privateConsole: true,
      });

      instance.job = job;
      stdin = job.stdin!;
      stdout = job.stdout!;
      stderr = job.stderr!;
      exited = job.exited.then(({ code }) => ({ code }));
      stopProcessGroup = () => job.stop();
    } else {
      const child = spawn(process.execPath, args, { stdio: "pipe", detached: true });

      instance.child = child;
      ({ stdin, stdout, stderr } = child);

      child.on("error", (error) => {
        instance.failure = error.message;
      });

      exited = new Promise((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });

      stopProcessGroup = async () => {
        const pid = child.pid!;

        try {
          process.kill(-pid, "SIGKILL");
        } catch (error) {
          const code = error instanceof Error && "code" in error ? error.code : undefined;

          if (code !== "ESRCH") {
            console.error("Could not terminate the terminal recorder process group:", error);
          }
        }

        await waitForGroup(pid, (error) =>
          console.error("Could not inspect the terminal recorder process group:", error),
        );
      };

      child.on("close", (code, signal) => {
        if (child.pid === undefined) {
          this.exited(instance, code, signal);
        }
      });
    }

    const drained = Promise.all([
      finished(stdout, { writable: false, cleanup: true }),
      finished(stderr, { writable: false, cleanup: true }),
    ]);

    void drained.catch(() => {});
    let code: number | null | undefined;
    let signal: NodeJS.Signals | null | undefined;

    void (async () => {
      ({ code, signal } = await exited);
      instance.stopping = true;
      await stopProcessGroup();
      // Descendants must release the pipes before buffered final replies can drain.
      await drained;
    })()
      .catch((error: unknown) => {
        instance.failure = String(error);
      })
      .finally(() => this.exited(instance, code, signal));

    instance.writer = new JsonWriter(stdin);
    stderr.on("data", (data: Buffer) => process.stderr.write(data));
    stdin.on("error", () => {});

    readLines(
      stdout,
      (line) => {
        if (this.instance !== instance) {
          return;
        }

        const message = JSON.parse(line.toString()) as RecorderMessage;

        if (message.type === "inputReady") {
          instance.pending.get(message.requestId)?.onInputReady?.();
        } else if (message.type === "reply") {
          const pending = instance.pending.get(message.reply.id);

          if (pending) {
            instance.pending.delete(message.reply.id);
            clearTimeout(pending.timer);
            pending.onReply?.(message.reply);
            if (message.reply.outcome === "succeeded") {
              pending.resolve(message.reply.result);
            } else if (message.reply.outcome === "failed") {
              pending.reject(new AppError(message.reply.error.code, message.reply.error.message));
            } else {
              pending.reject(
                new OperationError(
                  message.reply.error.code,
                  message.reply.error.message,
                  message.reply.outcome,
                  message.reply.result,
                ),
              );
            }
          }
        } else {
          this.events.message(message);
        }
      },
      (error) => this.stopAfterIpcFailure(instance, error.message),
    );
  }

  private exited(
    instance: Instance,
    code: number | null = null,
    signal: NodeJS.Signals | null = null,
  ): void {
    if (instance.finished) {
      return;
    }

    instance.finished = true;
    instance.stopping = true;
    instance.writer?.close();

    let reason: string | undefined = instance.failure?.trim();

    if (!reason) {
      if (signal) {
        reason = `Terminal recorder exited with signal ${signal}`;
      } else if (code !== null) {
        reason = `Terminal recorder exited with code ${code}`;
      } else {
        reason = "Terminal recorder exited";
      }
    }

    console.error(reason);
    for (const pending of instance.pending.values()) {
      clearTimeout(pending.timer);
      pending.onRecorderExit?.();

      pending.reject(
        pending.readOnly
          ? new AppError("recording_unavailable", reason)
          : new OperationError("recording_unavailable", reason, "unknown"),
      );
    }

    instance.pending.clear();
    this.instance = undefined;
    this.events.exit(reason);
    instance.finish();
  }

  async request<T>(message: RecorderCall, observer?: ReplyObserver): Promise<T> {
    return this.call<T>(await this.ensure(), message, { observer });
  }

  async requestWait(
    message: Extract<RecorderCall, { type: "wait" }>,
    signal?: AbortSignal,
  ): Promise<Exclude<RpcResult<"sessions.wait">, { reason: "ended" }> | { reason: "ended" }> {
    const instance = await this.ensure();

    signal?.throwIfAborted();
    const id = randomUUID();

    const cancel = (): void => {
      const pending = instance.pending.get(id);

      if (!pending || instance.stopping) {
        return;
      }

      if (instance.writer?.withdraw(id)) {
        instance.pending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(new AppError("cancelled", "Terminal wait cancelled"));

        return;
      }

      const cancellation: RecorderRequest = {
        type: "cancelWait",
        sessionId: message.sessionId,
        requestId: id,
      };

      if (!instance.writer?.send(cancellation, { owner: id })) {
        console.error("Could not deliver terminal wait cancellation");
      }
    };

    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await this.call(instance, message, { id });
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  async requestInput<Message extends RecorderInput>(
    message: Message,
    signal?: AbortSignal,
  ): Promise<InputResults[Message["type"]]> {
    const instance = await this.ensure();

    signal?.throwIfAborted();
    const id = randomUUID();
    let permissionSubmitted: boolean = false;

    const sendInputDecision = (decision: InputDecision): void => {
      const response: RecorderRequest = {
        type: "inputDecision",
        sessionId: message.sessionId,
        requestId: id,
        decision,
      };

      // Reserve one response per request even if ordinary messages fill the pipe.
      if (!instance.writer?.send(response, { owner: `inputDecision:${id}`, requestId: id })) {
        this.stopAfterIpcFailure(instance, "Could not deliver terminal input decision");
      }
    };

    const onInputReady = (): void => {
      if (permissionSubmitted || signal?.aborted || instance.stopping) {
        return;
      }

      permissionSubmitted = true;
      sendInputDecision("start");
    };

    const withdraw = (): void => {
      const pending: Pending | undefined = instance.pending.get(id);

      if (!pending || instance.stopping) {
        return;
      }

      // The request and its permission cannot be in the writer at the same time.
      const removed: boolean | undefined = instance.writer?.withdraw(id);

      if (permissionSubmitted && !removed) {
        return;
      }

      const reason: AppError =
        signal?.reason instanceof AppError
          ? signal.reason
          : new AppError("cancelled", "Terminal request cancelled before execution");

      if (!permissionSubmitted && removed) {
        instance.pending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(reason);

        return;
      }

      sendInputDecision(reason.code === "timeout" ? "timeout" : "cancelled");
    };

    signal?.addEventListener("abort", withdraw, { once: true });
    try {
      return await this.call<InputResults[Message["type"]]>(instance, message, {
        id,
        onInputReady,
      });
    } finally {
      signal?.removeEventListener("abort", withdraw);
    }
  }

  async endSession(
    sessionId: string,
    options: { terminateProgram?: () => Promise<void> } = {},
  ): Promise<void> {
    const instance = this.instance;

    if (!instance) {
      return;
    }

    let receipt: Reply | undefined;
    let termination: Promise<void> | undefined;
    const terminateProgram = options.terminateProgram;

    const terminate = terminateProgram
      ? (): Promise<void> => (termination ??= terminateProgram())
      : undefined;

    const finishStopping = async (): Promise<void> => {
      if (terminate) {
        await terminate();
      }

      // The instance is unavailable for writes before its buffered end results finish draining.
      await instance.done;
    };

    let failure: { error: unknown } | undefined;

    try {
      await instance.ready;
      if (!instance.stopping) {
        await this.call(
          instance,
          { type: "end", sessionId },
          {
            observer: {
              // Timeout terminates the program but retains this FIFO request for its final result.
              onTimeout: terminate,
              onReply: (reply: Reply): void => {
                receipt = reply;
              },
            },
          },
        );
      }
    } catch (error) {
      failure = { error };
    }

    try {
      if (instance.stopping) {
        await finishStopping();

        return;
      }

      if (failure) {
        const { error } = failure;

        if (!receipt) {
          if (!terminate && error instanceof AppError && error.code === "recording_unavailable") {
            if (!(error instanceof OperationError) || error.outcome === "failed") {
              return;
            }
          }

          // A missing acknowledgement cannot authorize termination after a definite send failure.
          throw error;
        }

        if (receipt.outcome === "failed" && receipt.error.code === "recording_unavailable") {
          return;
        }

        if (receipt.outcome === "failed" || !terminate) {
          throw error;
        }

        await terminate();
      }
    } finally {
      if (termination) {
        await termination;
      }
    }

    if (instance.stopping) {
      await finishStopping();
    }
  }

  create(message: CreateTerminal, observer?: ReplyObserver): Creation {
    const instance = this.ensure();
    const id = randomUUID();

    return {
      result: instance.then((owner) =>
        this.call<TerminalIdentity>(owner, { type: "create", ...message }, { id, observer }),
      ),
      cancel: async () => {
        const owner = await instance.catch(() => undefined);

        if (!owner || owner.finished) {
          return;
        }

        try {
          await this.call(owner, {
            type: "cancelCreate",
            sessionId: message.sessionId,
            createId: id,
          });
        } catch {
          // Only this recorder's empty process set can replace its failed acknowledgement.
          await this.stop(owner, "force");
        }
      },
    };
  }

  private call<T>(
    instance: Instance,
    message: RecorderCall | RecorderInput,
    { id = randomUUID(), observer, onInputReady }: CallOptions = {},
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      // Redraw's control deadlines already exclude time spent under output backpressure.
      const timer =
        message.type === "redraw"
          ? undefined
          : setTimeout(() => {
              if (observer?.onTimeout) {
                void observer.onTimeout().catch((error: unknown) => {
                  instance.pending.delete(id);
                  reject(error);
                });

                return;
              }

              // A timed-out create can still prove tmux started before the program ended.
              if (observer?.afterTimeout) {
                const pending: Map<string, Pending> = instance.pending;

                request.onReply = observer.afterTimeout.onReply;

                void observer.afterTimeout.until.then((): void => {
                  pending.delete(id);
                });
              } else {
                instance.pending.delete(id);
              }

              reject(
                new OperationError(
                  "timeout",
                  "Recorder did not acknowledge the operation",
                  "unknown",
                ),
              );
            }, limits.interactionTimeout);

      const request: Pending = {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        readOnly: ["snapshot", "wait", "activity"].includes(message.type),
        onInputReady,
        onReply: observer?.onReply,
        onRecorderExit: observer?.onRecorderExit,
      };

      instance.pending.set(id, request);
      try {
        this.write(instance, { ...message, id } as RecorderRequest);
        observer?.onSubmitted?.();
      } catch (error) {
        clearTimeout(timer);
        instance.pending.delete(id);
        reject(error);
      }
    });
  }

  private write(instance: Instance, message: RecorderRequest) {
    if (instance.stopping || !instance.writer) {
      throw new AppError("recording_unavailable", "Terminal recorder is unavailable");
    }

    const owner = "attachmentId" in message ? message.attachmentId : undefined;

    const requestId: string | undefined = "id" in message ? message.id : undefined;

    if (!instance.writer.send(message, { owner, requestId })) {
      throw new AppError("limit_exceeded", "Terminal IPC send backlog limit reached");
    }
  }

  send(message: RecorderRequest) {
    if (!this.instance) {
      throw new AppError("recording_unavailable", "Terminal recorder is unavailable");
    }

    this.write(this.instance, message);
  }

  detach(sessionId: string, attachmentId: string) {
    this.instance?.writer?.discard(attachmentId);
    if (this.available) {
      this.send({ type: "detach", sessionId, attachmentId });
    }
  }

  private terminate(instance: Instance) {
    if (instance.job) {
      instance.job.terminate();
    } else {
      instance.child?.kill("SIGKILL");
    }
  }

  private stopAfterIpcFailure(instance: Instance, reason: string): void {
    instance.failure = reason;
    void this.stop(instance, "force").catch(console.error);
  }

  private stop(instance: Instance, mode: "force" | "graceful" = "graceful"): Promise<void> {
    instance.stopping = true;
    if (mode === "force") {
      this.terminate(instance);
    }

    return (instance.closing ??= (async () => {
      await instance.ready.catch(() => {});
      if (instance.finished) {
        return;
      }

      const deadline: NodeJS.Timeout = setTimeout(
        (): void => this.terminate(instance),
        recorderShutdown.agentForceKillMs,
      );

      instance.writer?.close();
      if (mode === "force") {
        this.terminate(instance);
      } else if (instance.job) {
        instance.job.stdin!.end();
      } else {
        instance.child?.kill("SIGTERM");
      }

      try {
        await instance.done;
      } finally {
        clearTimeout(deadline);
      }
    })());
  }

  close() {
    return (this.closing ??= this.instance ? this.stop(this.instance) : Promise.resolve());
  }
}
