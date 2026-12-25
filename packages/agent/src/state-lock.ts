import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { windowsNative } from "@kiteline/shared/windows/native";
import { sameObject } from "./files/paths.js";
import { lockFileDescriptor } from "./install/paths.js";

type ReleaseLock = () => Promise<void>;

const stateLockName = "process.lock";

export function lockAgentRuntime(runDir: string): Promise<ReleaseLock> {
  if (process.platform === "win32") {
    return lockWindowsDirectory({
      directory: runDir,
      fileName: "agent.lock",
      directoryKind: "run",
    });
  }

  return lockUnixAgentFile(join(runDir, "agent.sock.lock"));
}

export function lockAgentState(dataDir: string): Promise<ReleaseLock> {
  if (process.platform === "win32") {
    return lockWindowsDirectory({
      directory: dataDir,
      fileName: stateLockName,
      directoryKind: "data",
    });
  }

  return lockUnixAgentFile(join(dataDir, stateLockName));
}

async function lockUnixAgentFile(path: string): Promise<ReleaseLock> {
  const flags = constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const file = await open(path, flags, 0o600);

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
