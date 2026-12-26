import { constants, lstatSync, type BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { shellQuote } from "@kiteline/shared/template";
import { windowsNative } from "@kiteline/shared/windows/native";
import { sameObject } from "./files/paths.js";
import { lockFileDescriptor } from "./install/paths.js";

type ReleaseLock = () => Promise<void>;

const stateLockName = "process.lock";
const unixRuntimeLockName = "agent.sock.lock";

// v0.5.0 refreshes lock directories every five seconds. A missed refresh cannot prove exit.
const legacyLockObservationMs = 6_000;

export function lockAgentRuntime(runDir: string): Promise<ReleaseLock> {
  if (process.platform === "win32") {
    return lockWindowsDirectory({
      directory: runDir,
      fileName: "agent.lock",
      directoryKind: "run",
    });
  }

  return lockUnixAgentFile(join(runDir, unixRuntimeLockName));
}

export function lockAgentState(
  dataDir: string,
  options?: { runDir: string },
): Promise<ReleaseLock> {
  if (process.platform === "win32") {
    return lockWindowsDirectory({
      directory: dataDir,
      fileName: stateLockName,
      directoryKind: "data",
    });
  }

  return lockUnixAgentFile(join(dataDir, stateLockName), options);
}

async function diagnoseLegacyLocks(paths: string[]): Promise<never> {
  const directories = new Map<string, BigIntStats>();

  for (const path of paths) {
    const lock = lstatSync(path, { bigint: true, throwIfNoEntry: false });

    if (lock?.isDirectory()) {
      directories.set(path, lock);
    }
  }

  const stop =
    "Disable automatic restarts and stop all old agent instances and bind commands first.";

  if (directories.size === 0) {
    throw new Error(`The old agent lock directory disappeared. ${stop} Then retry.`);
  }

  await delay(legacyLockObservationMs);

  for (const [path, before] of directories) {
    const after = lstatSync(path, { bigint: true, throwIfNoEntry: false });

    if (!after || !sameObject(before, after) || before.mtimeNs !== after.mtimeNs) {
      throw new Error(
        `The old agent lock directory at ${path} changed. An older agent may still be running. ${stop} Then retry.`,
      );
    }
  }

  const targets = [...directories.keys()].map(shellQuote).join(" ");

  throw new Error(
    [
      "Found a lock from an older agent (v0.5.0). Cannot tell whether it is still running.",
      stop,
      "A suspended process can still own a lock. Only after confirming all have exited, remove the empty lock directories and retry.",
      `rmdir ${targets}`,
    ].join("\n"),
  );
}

async function lockUnixAgentFile(path: string, options?: { runDir: string }): Promise<ReleaseLock> {
  const flags = constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;

  const file = await open(path, flags, 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EISDIR") {
      throw error;
    }

    const paths = [path];

    if (options) {
      paths.push(join(options.runDir, unixRuntimeLockName));
    }

    return diagnoseLegacyLocks(paths);
  });

  try {
    await lockFileDescriptor(file.fd, `Agent directory is already locked: ${path}`);

    // Older uninstallers can unlink the file between open and flock.
    const held = await file.stat({ bigint: true });
    const current = await lstat(path, { bigint: true });

    if (!held.isFile() || !sameObject(held, current)) {
      throw new Error(`Expected the locked regular file at ${path}`);
    }

    return () => file.close();
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function lockWindowsDirectory({
  directory,
  fileName,
  directoryKind,
}: {
  directory: string;
  fileName: string;
  directoryKind: "data" | "run";
}): Promise<ReleaseLock> {
  try {
    const path = join(directory, fileName);
    // Keep the lock file so subsequent owners lock the same object.
    const file = await open(path, "a");

    await file.close();
    const native = windowsNative();
    const handle = native.lock(path);

    return async () => native.closeHandle(handle);
  } catch (error) {
    const win32LockViolation = 33;

    if (error instanceof Error && "win32Code" in error && error.win32Code === win32LockViolation) {
      throw new Error(
        `Agent ${directoryKind} directory is already locked: ${directory} (Win32 error ${win32LockViolation})`,
        { cause: error },
      );
    }

    const reason = error instanceof Error ? error.message : String(error);

    throw new Error(`Could not lock agent ${directoryKind} directory ${directory}: ${reason}`, {
      cause: error,
    });
  }
}
