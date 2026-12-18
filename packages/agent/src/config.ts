import { homedir, userInfo } from "node:os";
import { resolve, isAbsolute, dirname } from "node:path";
import { mkdir } from "node:fs/promises";
import { readJson } from "@kiteline/shared/node/files";
import { AppError, integer, record, string } from "@kiteline/shared/protocol";
import { applicationPaths, installedPaths } from "./install/paths.js";
import { windowsNative } from "@kiteline/shared/windows/native";
import { windowsExecutable } from "./tools.js";
import { agentLimits } from "./limits.js";

export const stateFiles = {
  metadata: "agent.json",
  connection: "connection.json",
  config: "config.json",
  temporaryFiles: "temporary-files.json",
  tasks: "tasks",
} as const;

export interface AgentConfig {
  dataDir: string;
  runDir: string;
  shell: string;
  limits: typeof defaultAgentLimits;
}
export const defaultAgentLimits = {
  editorBytes: 2 * 1024 * 1024,
  transferBytes: 1024 * 1024 * 1024,
  imageBytes: 20 * 1024 * 1024,
  imagePixels: 20_000_000,
  transfersPerDevice: 4,
  searchTimeout: 10_000,
  gitWriteTimeout: 10 * 60_000,
  rpcTimeout: 30_000,
  terminalInputBytes: 256 * 1024,
  terminalSessionsPerDevice: 32,
  tasksPerDevice: 100,
  taskRunsPerDevice: 4,
  taskHistoryRuns: 20,
  taskOutputBytes: 1024 * 1024,
  taskOutputTotalBytes: 128 * 1024 * 1024,
};

const limitMaximums: Partial<Record<keyof typeof defaultAgentLimits, number>> = {
  tasksPerDevice: 300,
  rpcTimeout: agentLimits.maxTimerDelay - agentLimits.localClientGraceMs,
  searchTimeout: agentLimits.maxTimerDelay,
  gitWriteTimeout: agentLimits.maxTimerDelay,
};

export interface Identity {
  deviceId: string;
  deviceToken: string;
  server: string;
}
export async function agentPaths() {
  const installed = await installedPaths();

  if (installed) {
    return installed;
  }

  return applicationPaths(
    homedir(),
    process.env.KITELINE_AGENT_HOME ??
      (process.platform === "win32"
        ? resolve(windowsNative().identity().localAppData, "kiteline-agent")
        : undefined),
    process.env.KITELINE_AGENT_RUN_DIR,
  );
}

export async function privateDirectory(path: string) {
  if (process.platform === "win32") {
    const parent = dirname(path);

    if (parent === path) {
      throw new AppError(
        "invalid_argument",
        "Private application directory must not be a drive or share root",
      );
    }

    if (dirname(parent) !== parent) {
      await mkdir(parent, { recursive: true });
    }

    windowsNative().privateDirectory(path);
  } else {
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
}

export async function agentConfig(): Promise<AgentConfig> {
  const { dataDir, runDir } = await agentPaths();
  let input: Record<string, unknown> = {};

  try {
    input = record(await readJson(resolve(dataDir, stateFiles.config)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  const settings = record(input.limits ?? {});
  const defaults = { ...defaultAgentLimits };

  for (const key of Object.keys(defaults) as (keyof typeof defaults)[]) {
    if (settings[key] !== undefined) {
      defaults[key] = integer(settings[key], key, 1, limitMaximums[key] ?? Number.MAX_SAFE_INTEGER);
    }
  }

  let shell: string;

  if (input.shell !== undefined) {
    shell = string(input.shell, "shell");
  } else if (process.platform === "win32") {
    shell = await powershell();
  } else {
    shell = userInfo().shell || "/bin/sh";
  }

  if (!isAbsolute(shell)) {
    throw new AppError("invalid_argument", "Shell must be an absolute path");
  }

  return { dataDir, runDir, shell, limits: defaults };
}

async function powershell() {
  return windowsExecutable("pwsh").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") {
      throw error;
    }

    return windowsExecutable(
      resolve(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    );
  });
}

export async function readIdentity(config: AgentConfig): Promise<Identity> {
  let value: Record<string, unknown>;

  try {
    value = record(await readJson(resolve(config.dataDir, stateFiles.connection)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new AppError("not_found", "Device is not bound; run kiteline-agent bind");
    }

    throw error;
  }

  const server = new URL(string(value.server, "server"));

  if (server.protocol !== "http:" && server.protocol !== "https:") {
    throw new AppError("invalid_argument", "server must use HTTP or HTTPS");
  }

  return {
    server: server.origin,
    deviceId: string(value.deviceId),
    deviceToken: string(value.deviceToken),
  };
}
