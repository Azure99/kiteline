import type { AgentEnvironment, Device, Repo, Workspace } from "@kiteline/shared/protocol";
import type { WorkspaceStatus } from "../devices/workspace-status";
import type { TFunction } from "i18next";

const namedTerminalLimit = 3;

export function programWarningMessage(t: TFunction, names: readonly string[]): string | undefined {
  if (!names.length) {
    return undefined;
  }

  const terminalNames = names
    .slice(0, namedTerminalLimit)
    .join(t(($) => $.git.programNameSeparator));

  if (names.length > namedTerminalLimit) {
    return t(($) => $.git.programsRunningMore, {
      names: terminalNames,
      count: names.length,
      extraCount: names.length - namedTerminalLimit,
    });
  }

  return t(($) => $.git.programsRunning, { names: terminalNames, count: names.length });
}

export function programWarningConfirmation(
  t: TFunction,
  confirmation: string,
  programWarning: string | undefined,
): string {
  if (!programWarning) {
    return confirmation;
  }

  return t(($) => $.git.programWarningConfirmation, { warning: programWarning, confirmation });
}

export function activeProgramWarning(
  t: TFunction,
  device: Device,
  repo: Repo | undefined,
  statuses: ReadonlyMap<string, WorkspaceStatus>,
): string | undefined {
  if (!repo) {
    return;
  }

  const names = programWarningTerminalNames({
    deviceId: device.id,
    repoRootPath: repo.rootPath,
    workspaces: device.snapshot?.workspaces ?? [],
    statuses,
    os: device.environment?.os,
  });

  return programWarningMessage(t, names);
}

interface ProgramWarningInput {
  deviceId: string;
  repoRootPath: string;
  workspaces: readonly Workspace[];
  statuses: ReadonlyMap<string, WorkspaceStatus>;
  os?: AgentEnvironment["os"];
}

function comparisonPath(path: string, os: AgentEnvironment["os"] | undefined): string {
  let normalized = os === "windows" ? path.replace(/\\/g, "/").toLowerCase() : path;

  while (normalized.endsWith("/") && normalized !== "/") {
    normalized = normalized.slice(0, -1);
  }

  return normalized;
}

function containsPath(parent: string, child: string): boolean {
  if (parent === child) {
    return true;
  }

  const prefix = parent.endsWith("/") ? parent : `${parent}/`;

  return child.startsWith(prefix);
}

export function programWarningTerminalNames({
  deviceId,
  repoRootPath,
  workspaces,
  statuses,
  os,
}: ProgramWarningInput): string[] {
  const repositoryRoot = comparisonPath(repoRootPath, os);
  const relatedWorkspaces = new Set<string>();

  for (const workspace of workspaces) {
    const workspaceRoot = comparisonPath(workspace.path, os);

    if (
      containsPath(repositoryRoot, workspaceRoot) ||
      containsPath(workspaceRoot, repositoryRoot)
    ) {
      relatedWorkspaces.add(workspace.id);
    }
  }

  const names: string[] = [];

  for (const status of statuses.values()) {
    for (const terminal of status.terminals) {
      if (terminal.deviceId !== deviceId) {
        continue;
      }

      if (!relatedWorkspaces.has(terminal.workspaceId)) {
        continue;
      }

      const states = terminal.summary?.states ?? [];

      if (states.some((state) => state === "working" || state === "blocked")) {
        names.push(terminal.name);
      }
    }
  }

  return names;
}
