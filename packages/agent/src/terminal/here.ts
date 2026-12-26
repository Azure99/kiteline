import { constants, realpathSync } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, isAbsolute, resolve } from "node:path";
import {
  AppError,
  record,
  string,
  type HereDirectory,
  type HereLocation,
  type HereWorkspace,
} from "@kiteline/shared/protocol";
import type { HereProgram } from "@kiteline/shared/protocol/ipc";
import { includesDirectory, workspaceIdentity } from "@kiteline/shared/terminal/node";
import { windowsExecutable } from "../tools.js";

export function checkHereConnection(expected: unknown, connectionId?: string): string {
  if (!connectionId || connectionId !== expected) {
    throw new AppError("offline", "The local agent connection changed. Run kiteline here again.");
  }

  return connectionId;
}

export function parseHereWorkspace(
  here: Record<string, unknown>,
  connectionId?: string,
): HereWorkspace {
  return {
    connectionId: checkHereConnection(here.connectionId, connectionId),
    workspaceIdentity: string(here.workspaceIdentity),
  };
}

export function parseHereLocation(value: unknown, connectionId?: string): HereLocation {
  const here = record(value);
  const directory = record(here.directory);

  return {
    ...parseHereWorkspace(here, connectionId),
    directory: { path: string(directory.path), identity: string(directory.identity) },
  };
}

export function parseHereProgram(value: unknown): HereProgram {
  const program = record(value);

  if (!Array.isArray(program.args)) {
    throw new AppError("invalid_argument", "Expected program arguments");
  }

  const args: string[] = program.args.map((argument: unknown): string => {
    if (typeof argument !== "string" || argument.includes("\0")) {
      throw new AppError("invalid_argument", "Invalid program argument");
    }

    return argument;
  });

  return { executable: string(program.executable, "program"), args };
}

export function checkHereDirectory(directory: HereDirectory): void {
  try {
    if (workspaceIdentity(directory.path) === directory.identity) {
      return;
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }

  throw new AppError("source_changed", `Directory moved or replaced: ${directory.path}`);
}

export function checkHereLocation(workspacePath: string, here: HereLocation): void {
  checkHereDirectory({ path: workspacePath, identity: here.workspaceIdentity });
  checkHereDirectory(here.directory);

  const root = realpathSync.native(workspacePath);
  const directory = realpathSync.native(here.directory.path);

  if (!includesDirectory(root, directory)) {
    throw new AppError("source_changed", "Current directory is outside the selected workspace");
  }
}

export async function resolveHereExecutable(
  executable: string,
  directory: string,
): Promise<string> {
  if (process.platform === "win32") {
    const path = /[\\/]/.test(executable) ? resolve(directory, executable) : executable;

    return windowsExecutable(path);
  }

  const search = executable.includes("/") ? [""] : (process.env.PATH ?? "").split(delimiter);

  for (const entry of search) {
    // Let the kernel follow symlinks and check each component before "..".
    const path = entry ? `${entry}/${executable}` : executable;
    const candidate = isAbsolute(path) ? path : `${directory}/${path}`;

    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) {
        return candidate;
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error)) {
        throw error;
      }

      if (error.code !== "ENOENT" && error.code !== "ENOTDIR" && error.code !== "EACCES") {
        throw error;
      }
    }
  }

  throw new AppError("not_found", `Executable not found in the agent environment: ${executable}`);
}
