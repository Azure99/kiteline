import { taskLimits } from "../limits.js";
import { spawn, type ChildProcess } from "node:child_process";
import { open, type FileHandle } from "node:fs/promises";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { asError, type TaskRun } from "@kiteline/shared/protocol";
import { stopGroup, waitForGroup } from "../process-group.js";
import { JobChild, spawnJob } from "@kiteline/shared/windows/job";
import {
  internalNodeEnvironment,
  nodeEnvironmentKeys,
  terminalIdentityEnvironmentNames,
} from "@kiteline/shared/terminal/node";
import type { TaskOutputs } from "./outputs.js";

function diagnostic(error: unknown) {
  return Buffer.from(asError(error).message).subarray(0, taskLimits.diagnosticBytes).toString();
}

export class TaskProcess {
  readonly output: TaskRun["output"] = { stdoutBytes: 0, stderrBytes: 0, truncated: false };
  readonly done: Promise<{
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    diagnostic?: string;
  }>;

  readonly pid?: number;
  stopReason?: "requested_stop" | "agent_stop";
  private readonly groupDone: Promise<void>;
  private groupEnded = false;
  private lifecycleDiagnostic?: string;
  private stopping?: Promise<void>;

  static async start(
    shell: string,
    run: TaskRun,
    outputs: ReturnType<TaskOutputs["forRun"]>,
  ): Promise<TaskProcess> {
    const environment =
      process.platform === "win32" ? internalNodeEnvironment() : { ...process.env };

    const taskIdentity = {
      KITELINE_TASK_ID: run.taskId,
      KITELINE_TASK_REVISION: String(run.parameters.taskRevision),
    };

    const identityNames = new Set([
      ...Object.values(terminalIdentityEnvironmentNames),
      ...Object.keys(taskIdentity),
    ]);

    for (const key of Object.keys(environment)) {
      const name = process.platform === "win32" ? key.toUpperCase() : key;

      if (identityNames.has(name)) {
        delete environment[key];
      }
    }

    Object.assign(environment, taskIdentity);

    const child =
      process.platform === "win32"
        ? await spawnJob(
            process.execPath,
            [
              fileURLToPath(new URL("./windows-bootstrap.js", import.meta.url)),
              JSON.stringify(
                Object.fromEntries(
                  Object.entries(process.env).filter(([key]) =>
                    nodeEnvironmentKeys.includes(key.toUpperCase()),
                  ),
                ),
              ),
              shell,
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              run.parameters.command,
            ],
            {
              cwd: run.parameters.cwd,
              env: environment,
              stdio: ["ignore", "pipe", "pipe"],
              privateConsole: true,
            },
          )
        : spawn(shell, ["-c", run.parameters.command], {
            cwd: run.parameters.cwd,
            detached: true,
            stdio: ["ignore", "pipe", "pipe"],
            env: environment,
          });

    return new TaskProcess(child, outputs);
  }

  private constructor(
    private readonly child: ChildProcess | JobChild,
    private readonly outputs: ReturnType<TaskOutputs["forRun"]>,
  ) {
    this.pid = child.pid;
    let failure: string | undefined;

    const exited =
      child instanceof JobChild
        ? child.exited.then((result) => ({ exitCode: result.code, signal: null }))
        : new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
            child.on("error", (error) => {
              failure = diagnostic(error);
              if (!this.pid) {
                resolve({ exitCode: null, signal: null });
              }
            });

            child.once("exit", (exitCode, signal) => resolve({ exitCode, signal }));
          });

    const output = Promise.all([
      this.drain(this.child.stdout!, "stdout", outputs.path("stdout")),
      this.drain(this.child.stderr!, "stderr", outputs.path("stderr")),
    ]);

    const groupDone = (async () => {
      await exited;
      if (child instanceof JobChild) {
        await child.empty;
      } else if (this.pid) {
        await waitForGroup(this.pid, (error) => this.reportLifecycleError(error));
      }

      this.groupEnded = true;
    })();

    this.groupDone = groupDone;

    this.done = (async () => {
      const result = await exited;

      await groupDone;
      await this.stopping;

      // A descendant that left the process group can hold the pipes open indefinitely; stop
      // waiting shortly after the group ends and record the output as incomplete.
      const timer = setTimeout(() => {
        if (!this.child.stdout!.readableEnded || !this.child.stderr!.readableEnded) {
          this.output.error ??= "Output pipes did not close after the process group ended";
          this.child.stdout!.destroy();
          this.child.stderr!.destroy();
        }
      }, 1000);

      try {
        await output;
      } finally {
        clearTimeout(timer);
      }

      return { ...result, diagnostic: failure ?? this.lifecycleDiagnostic };
    })();
  }

  stop(reason: "requested_stop" | "agent_stop") {
    if (this.groupEnded) {
      return Promise.resolve();
    }

    this.stopReason ??= reason;
    this.stopping ??= this.stopGroup();

    return this.stopping;
  }

  private async stopGroup(): Promise<void> {
    if (!this.pid) {
      return;
    }

    if (this.child instanceof JobChild) {
      this.child.terminate();
      await this.groupDone;

      return;
    }

    await stopGroup(
      this.pid,
      (): Promise<void> => this.groupDone,
      taskLimits.stopGraceMs,
      (error) => this.reportLifecycleError(error),
    );
  }

  private reportLifecycleError(error: unknown) {
    if (!this.lifecycleDiagnostic) {
      this.lifecycleDiagnostic = diagnostic(error);
      console.error("Scheduled task process group:", this.lifecycleDiagnostic);
    }
  }

  private async drain(stream: Readable, name: "stdout" | "stderr", path: string) {
    let file: FileHandle | undefined;
    const key = name === "stdout" ? "stdoutBytes" : "stderrBytes";

    const opening = (async () => {
      try {
        file = await open(path, "wx", 0o600);
      } catch (error) {
        this.output.error ??= diagnostic(error);
      }
    })();

    // Subscribe before awaiting disk I/O: Node resumes unread pipes when a child exits.
    try {
      for await (const bytes of stream) {
        await opening;
        const chunk = Buffer.from(bytes as Uint8Array);

        if (!file || this.output.error) {
          continue;
        }

        const reserved = this.outputs.reserve(chunk.length);

        if (reserved < chunk.length) {
          this.output.truncated = true;
        }

        // Reserve before awaiting: stdout and stderr share both budgets.
        this.output[key] += reserved;
        let written = 0;

        try {
          while (written < reserved) {
            const part = await file.write(chunk, written, reserved - written, null);

            if (!part.bytesWritten) {
              throw new Error("Output write made no progress");
            }

            written += part.bytesWritten;
          }
        } catch (error) {
          this.output.error ??= diagnostic(error);
        } finally {
          this.output[key] -= reserved - written;
          this.outputs.release(reserved - written);
        }
      }
    } catch (error) {
      this.output.error ??= diagnostic(error);
      stream.resume();
    } finally {
      try {
        await opening;
        await file?.close();
      } catch (error) {
        this.output.error ??= diagnostic(error);
      }
    }
  }
}
