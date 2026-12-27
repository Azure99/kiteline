import { readFile, readdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

function signalGroup(pid: number, signal: "SIGTERM" | "SIGKILL" | 0): "missing" | "present" {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    const code: unknown = error instanceof Error && "code" in error ? error.code : undefined;

    if (code === "ESRCH") {
      return "missing";
    }

    // macOS reports EPERM both for zombies and for live members owned by another user.
    if (process.platform !== "darwin" || code !== "EPERM") {
      throw error;
    }
  }

  return "present";
}

async function darwinGroupMayBeRunning(pid: number): Promise<boolean> {
  const { stdout, stderr } = await promisify(execFile)(
    "/bin/ps",
    ["-ax", "-o", "pgid=", "-o", "stat="],
    {
      env: { ...process.env, LC_ALL: "C" },
      timeout: 2000,
      killSignal: "SIGKILL",
      maxBuffer: 4 * 1024 * 1024,
    },
  );

  if (stderr.trim() || !stdout.trim() || !stdout.endsWith("\n")) {
    throw new Error("Cannot read the process group snapshot");
  }

  let foundMember = false;

  for (const line of stdout.trim().split("\n")) {
    // An exiting process can have a state such as "?E".
    const fields = /^\s*(\d+)\s+(\S)\S*\s*$/.exec(line);

    if (!fields) {
      throw new Error("Cannot parse the process group snapshot");
    }

    const [, processGroup, state] = fields;

    if (Number(processGroup) !== pid) {
      continue;
    }

    if (state !== "Z") {
      return true;
    }

    foundMember = true;
  }

  // An empty match needs a second check for ESRCH, even when ps succeeded.
  return !foundMember;
}

async function linuxGroupRunning(pid: number): Promise<boolean> {
  // Linux keeps exited descendants as zombies until their parent reaps them.
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/.test(name)) {
      continue;
    }

    try {
      const value = await readFile(`/proc/${name}/stat`, "utf8");
      // state, ppid, and pgrp follow the final parenthesis of comm.
      const fields = /^ ([A-Za-z]) \d+ (\d+) /.exec(value.slice(value.lastIndexOf(")") + 1));

      if (!fields) {
        throw new Error("Cannot parse the process group snapshot");
      }

      const [, state, processGroup] = fields;

      if (Number(processGroup) === pid && state !== "Z" && state !== "X") {
        return true;
      }
    } catch (error) {
      const code: unknown = error instanceof Error && "code" in error ? error.code : undefined;

      if (code !== "ENOENT" && code !== "ESRCH") {
        throw error;
      }
    }
  }

  return false;
}

export async function waitForGroup(
  pid: number,
  onError: (error: unknown) => void,
  mayCheckForZombies: () => boolean = () => true,
): Promise<void> {
  let interval = 50;

  while (true) {
    try {
      if (signalGroup(pid, 0) === "missing") {
        return;
      }

      // A Git TERM handler can still fork during a scan. Wait for the KILL attempt first.
      if (mayCheckForZombies()) {
        const running: boolean =
          process.platform === "darwin"
            ? await darwinGroupMayBeRunning(pid)
            : await linuxGroupRunning(pid);

        if (!running) {
          return;
        }
      }
    } catch (error) {
      // An unreadable process table never counts as exited, so a persistent failure keeps waiting.
      onError(error);
    }

    await delay(interval);
    interval = Math.min(interval * 2, 500);
  }
}

export async function stopGroup(
  pid: number,
  waitForExit: (mayCheckForZombies: () => boolean) => Promise<void>,
  graceMs: number,
  onError: (error: unknown) => void,
): Promise<void> {
  let mayCheckForZombies = false;

  const signal = (name: "SIGTERM" | "SIGKILL"): void => {
    try {
      const group = signalGroup(pid, name);

      mayCheckForZombies = name === "SIGKILL" && group === "present";
    } catch (error) {
      onError(error);
    }
  };

  signal("SIGTERM");
  const timer = setTimeout(() => signal("SIGKILL"), graceMs);

  try {
    await waitForExit(() => mayCheckForZombies);
  } finally {
    clearTimeout(timer);
  }
}
