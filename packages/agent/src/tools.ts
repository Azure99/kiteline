import { lstat, stat } from "node:fs/promises";
import { join } from "node:path";
import { absolutePath } from "@kiteline/shared/protocol";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { finished } from "node:stream/promises";
import { spawnJob } from "@kiteline/shared/windows/job";
import { BytePrefix } from "@kiteline/shared/node/buffers";
import { nativeDirectory } from "@kiteline/shared/node/paths";

export const ripgrepBinary = join(
  nativeDirectory,
  "bin",
  process.platform === "win32" ? "rg.exe" : "rg",
);

export async function windowsExecutable(file: string, env = process.env) {
  const fullPath = (value: string) => {
    try {
      return absolutePath(value, "windows");
    } catch {
      return undefined;
    }
  };

  const name = /\.exe$/i.test(file) ? file : file + ".exe";

  const explicitPath = fullPath(name);
  let candidates: string[];

  if (explicitPath) {
    candidates = [name];
  } else if (/[/\\:]/.test(name)) {
    candidates = [];
  } else {
    candidates = (
      Object.entries(env).findLast(
        ([key, value]) => key.toUpperCase() === "PATH" && value !== undefined,
      )?.[1] ?? ""
    )
      .split(";")
      .flatMap((directory) => {
        directory = directory.replace(/^"(.*)"$/, "$1");

        return fullPath(directory) ? [join(directory, name)] : [];
      });
  }

  for (const path of candidates) {
    try {
      if ((await stat(path)).isFile()) {
        return path;
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error)) {
        throw error;
      }

      if (error.code === "ENOENT" || error.code === "ENOTDIR") {
        continue;
      }

      // Windows app execution aliases can deny stat and fail to start in a Job.
      if (!explicitPath && error.code === "EACCES" && (await lstat(path)).isSymbolicLink()) {
        continue;
      }

      throw error;
    }
  }

  throw Object.assign(new Error(`Native executable not found in the current PATH: ${file}`), {
    code: "ENOENT",
  });
}

// Installation/runtime probes share one bounded command path; Windows retains the entire Job.
export async function toolCommand(
  file: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeout?: number } = {},
): Promise<string> {
  const { env = process.env, timeout = 3000 } = options;

  if (process.platform !== "win32") {
    return (
      await promisify(execFile)(file, args, {
        env,
        cwd: options.cwd,
        signal: options.signal,
        timeout,
        encoding: "utf8",
        maxBuffer: 16 * 1024,
      })
    ).stdout.trim();
  }

  const signal = AbortSignal.any([
    AbortSignal.timeout(timeout),
    ...(options.signal ? [options.signal] : []),
  ]);

  const executable = await windowsExecutable(file, env);

  signal.throwIfAborted();

  const child = await spawnJob(executable, args, {
    cwd: options.cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let failure: unknown;
  const stop = () => child.terminate();

  signal.addEventListener("abort", stop, { once: true });

  const stdout = new BytePrefix(16 * 1024);
  const stderr = new BytePrefix(16 * 1024);

  for (const [stream, bytes] of [
    [child.stdout!, stdout],
    [child.stderr!, stderr],
  ] as const) {
    stream.on("data", (data: Buffer) => {
      bytes.append(data);
      if (bytes.truncated) {
        failure ??= new Error("Tool output exceeds the size limit");
        stop();
      }
    });
  }

  const output = Promise.all(
    [child.stdout!, child.stderr!].map((stream) =>
      finished(stream, { writable: false, cleanup: true }).catch((error) => {
        failure ??= error;
        stop();
      }),
    ),
  );

  if (signal.aborted) {
    stop();
  }

  const result = await child.exited;

  await child.empty;

  const timer = setTimeout(() => {
    child.stdout!.destroy(new Error("Tool output did not close after its Job ended"));
    child.stderr!.destroy(new Error("Tool output did not close after its Job ended"));
  }, 1000);

  try {
    await output;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }

  signal.throwIfAborted();
  if (failure) {
    throw failure;
  }

  if (result.code !== 0) {
    throw Object.assign(new Error(stderr.text().trim() || `${file} exited with ${result.code}`), {
      code: result.code,
    });
  }

  return stdout.text().trim();
}
