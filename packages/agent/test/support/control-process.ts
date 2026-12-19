import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { msysDirectory, msysPath, tmux } from "@kiteline/shared/terminal/node";
import { powershellPath } from "../../../../scripts/test-support/terminal.ts";

const execute = promisify(execFile);

type ProcessIdentity = () => Promise<string>;

export async function readWindowsPid(msysPid: string): Promise<number> {
  // The tmux PID is an MSYS identity; only /proc/<pid>/winpid identifies the native process.
  const { stdout } = await execute(join(msysDirectory, "usr/bin/bash.exe"), [
    "--noprofile",
    "--norc",
    msysPath(fileURLToPath(new URL("./control-winpid.sh", import.meta.url))),
    msysPid,
  ]);

  const nativePid = Number(stdout.trim());

  if (!Number.isSafeInteger(nativePid) || nativePid <= 0) {
    throw new Error("Invalid native tmux PID");
  }

  return nativePid;
}

async function linuxIdentity(pid: number): Promise<string> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    // The command field can contain spaces and parentheses; fields after it begin with state.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const stateIndex = 0;
    const startTimeIndex = 19;
    const state = fields[stateIndex];

    return state === "Z" || state === "X" ? "" : fields[startTimeIndex]!;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return "";
    }

    throw error;
  }
}

async function macosIdentity(pid: number): Promise<string> {
  const { stdout } = await execute("/bin/ps", ["-ax", "-o", "pid=,stat=,lstart="], {
    env: { ...process.env, LC_ALL: "C" },
  });

  for (const line of stdout.split("\n")) {
    const [candidatePid, state, ...started] = line.trim().split(/\s+/);

    if (Number(candidatePid) !== pid) {
      continue;
    }

    return !state || state.startsWith("Z") ? "" : started.join(" ");
  }

  return "";
}

export async function readConsoleProcessIds(pid: number): Promise<number[]> {
  const { stdout } = await execute(powershellPath(), [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    fileURLToPath(new URL("./console-processes.ps1", import.meta.url)),
    "-TargetPid",
    String(pid),
  ]);

  return stdout.trim().split(/\s+/).map(Number);
}

async function windowsIdentity(pid: number): Promise<string> {
  const { stdout } = await execute(powershellPath(), [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    fileURLToPath(new URL("./control-process.ps1", import.meta.url)),
    "-ControlPid",
    String(pid),
  ]);

  return stdout.trim();
}

export async function controlProcessPid(socket: string): Promise<number> {
  const clients = (
    await tmux(socket, ["list-clients", "-F", "#{?client_control_mode,#{client_pid},}"])
  )
    .trim()
    .split("\n")
    .filter(Boolean);

  const [client] = clients;

  if (clients.length !== 1 || !client) {
    throw new Error("Expected one tmux control client");
  }

  return process.platform === "win32" ? readWindowsPid(client) : Number(client);
}

export async function observeControlProcess(socket: string): Promise<() => Promise<boolean>> {
  return observeProcess(await controlProcessPid(socket));
}

export async function observeProcess(pid: number): Promise<() => Promise<boolean>> {
  let identity: ProcessIdentity;

  if (process.platform === "win32") {
    identity = () => windowsIdentity(pid);
  } else if (process.platform === "linux") {
    identity = () => linuxIdentity(pid);
  } else {
    identity = () => macosIdentity(pid);
  }

  const started = await identity();

  if (!started) {
    throw new Error("Terminal process exited before observation");
  }

  return async () => (await identity()) === started;
}
