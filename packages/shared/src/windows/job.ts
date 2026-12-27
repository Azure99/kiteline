import { Socket } from "node:net";
import { writeSync } from "node:fs";
import { windowsNative, type JobStdio, type NativeHandle } from "./native.js";

interface JobOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: [JobStdio, JobStdio, JobStdio];
  privateConsole?: boolean;
}

function quote(value: string) {
  if (value.includes("\0")) {
    throw new Error("Process arguments cannot contain NUL");
  }

  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

function environmentBlock(environment: NodeJS.ProcessEnv) {
  const values = new Map<string, [string, string]>();

  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) {
      continue;
    }

    if (key.includes("\0") || key.includes("=") || value.includes("\0")) {
      throw new Error("Invalid process environment");
    }

    values.set(key.toUpperCase(), [key, value]);
  }

  return (
    [...values.entries()]
      .sort(([leftKey], [rightKey]): number => {
        if (leftKey < rightKey) {
          return -1;
        }

        return leftKey > rightKey ? 1 : 0;
      })
      .map(([, [key, value]]) => `${key}=${value}`)
      .join("\0") + "\0\0"
  );
}

export class JobChild {
  private readonly timer: NodeJS.Timeout;
  private resolveExit?: (result: { code: number }) => void;
  private resolveEmpty!: () => void;
  readonly exited = new Promise<{ code: number }>((resolve) => {
    this.resolveExit = resolve;
  });

  readonly empty = new Promise<void>((resolve) => {
    this.resolveEmpty = resolve;
  });

  private released = false;
  private terminating = false;
  private fail(error: unknown): never {
    try {
      writeSync(2, `Windows Job ownership failed: ${String(error)}\n`);
    } finally {
      process.exit(1);
    }
  }

  constructor(
    private readonly handle: NativeHandle,
    readonly pid: number,
    public stdin: Socket | undefined,
    public stdout: Socket | undefined,
    public stderr: Socket | undefined,
  ) {
    const native = windowsNative();

    this.timer = setInterval(() => {
      try {
        const status = native.jobInspect(handle);

        if (status.code !== undefined && this.resolveExit) {
          this.resolveExit({ code: status.code });
          this.resolveExit = undefined;
        }

        if (status.active === 0 && status.code !== undefined) {
          native.jobRelease(handle);
          clearInterval(this.timer);
          this.released = true;
          this.resolveEmpty();
        }
      } catch (error) {
        this.fail(error);
      }
    }, 10);
  }

  releaseStreamsAndUnref(): void {
    // Closed sockets still retain the command's output and callbacks through their listeners.
    this.stdin = undefined;
    this.stdout = undefined;
    this.stderr = undefined;
    this.timer.unref();
  }

  terminate() {
    if (this.released || this.terminating) {
      return;
    }

    try {
      windowsNative().jobTerminate(this.handle);
    } catch (error) {
      this.fail(error);
    }

    this.terminating = true;
  }

  stop() {
    this.terminate();

    return this.empty;
  }
}

export async function spawnJob(executable: string, args: string[], options: JobOptions = {}) {
  const native = windowsNative();

  const child = native.jobStart(
    executable,
    [executable, ...args].map(quote).join(" "),
    options.cwd ?? "",
    environmentBlock(options.env ?? process.env),
    options.stdio ?? ["pipe", "pipe", "pipe"],
    options.privateConsole ?? false,
  );

  const streams: (Socket | undefined)[] = [];
  const unowned = new Set(child.fds.filter((fd) => fd >= 0));
  let job: JobChild | undefined;

  try {
    for (const [index, fd] of child.fds.entries()) {
      const stream =
        fd < 0 ? undefined : new Socket({ fd, readable: index !== 0, writable: index === 0 });

      unowned.delete(fd);
      streams.push(stream);
    }

    streams[0]?.on("error", () => {});
    job = new JobChild(child.handle, child.pid, streams[0], streams[1], streams[2]);
    native.jobResume(child.handle);

    return job;
  } catch (error) {
    job ??= new JobChild(child.handle, child.pid, streams[0], streams[1], streams[2]);
    const errors = [error];

    for (const stream of streams) {
      stream?.destroy();
    }

    for (const fd of unowned) {
      try {
        native.closeFd(fd);
      } catch (cleanupError) {
        errors.push(cleanupError);
      }
    }

    await job.stop();
    if (errors.length > 1) {
      throw new AggregateError(errors, "Job startup and cleanup failed", { cause: error });
    }

    throw error;
  }
}
