import { expect, test } from "vitest";
import type { AgentEnvironment, ProgramState, Workspace } from "@kiteline/shared/protocol";
import type { TerminalStatus, WorkspaceStatus } from "../src/devices/workspace-status";
import { programWarningMessage, programWarningTerminalNames } from "../src/git/program-warning";
import { createInstance } from "i18next";
import { resources } from "../src/i18n";
import type { ReceivedReport } from "../src/terminal/reports";

const deviceId = "development-device";

test.each([
  { language: "zh-CN", names: ["Shell 9"], expected: "Shell 9 里有程序正在运行。" },
  {
    language: "zh-CN",
    names: ["Shell 9", "Shell 11"],
    expected: "Shell 9、Shell 11 里有程序正在运行。",
  },
  {
    language: "zh-CN",
    names: ["Shell 9", "Shell 11", "Shell 12"],
    expected: "Shell 9、Shell 11、Shell 12 里有程序正在运行。",
  },
  {
    language: "zh-CN",
    names: ["Shell 9", "Shell 11", "Shell 12", "Shell 14"],
    expected: "Shell 9、Shell 11、Shell 12 等 4 个终端里有程序正在运行。",
  },
  { language: "en", names: ["Shell 9"], expected: "A program is running in Shell 9." },
  {
    language: "en",
    names: ["Shell 9", "Shell 11"],
    expected: "Programs are running in Shell 9, Shell 11.",
  },
  {
    language: "en",
    names: ["Shell 9", "Shell 11", "Shell 12", "Shell 14"],
    expected: "Programs are running in Shell 9, Shell 11, Shell 12, 1 more.",
  },
])("program warning wording in $language with $names", async ({ language, names, expected }) => {
  const translation = createInstance();

  await translation.init({ resources, lng: language, interpolation: { escapeValue: false } });
  expect(programWarningMessage(translation.t, names)).toBe(expected);
  expect(programWarningMessage(translation.t, [])).toBeUndefined();
});

const application: Workspace = {
  id: "application",
  name: "Application",
  path: "/projects/application",
};

function terminal({
  name,
  states,
  workspaceId = application.id,
  device = deviceId,
  current = true,
  report,
}: {
  name: string;
  states?: ProgramState[];
  workspaceId?: string;
  device?: string;
  current?: boolean;
  report?: ReceivedReport;
}): TerminalStatus {
  return {
    deviceId: device,
    workspaceId,
    sessionId: name,
    name,
    summary: states ? { states, records: states.length } : undefined,
    current,
    report,
  };
}

function workspaceStatus(terminals: TerminalStatus[]): WorkspaceStatus {
  return { terminals, stale: false, offline: false };
}

test("any working or blocked program triggers a warning even when another state leads the terminal", () => {
  const statuses = new Map<string, WorkspaceStatus>([
    [
      `${deviceId}/${application.id}`,
      workspaceStatus([
        terminal({ name: "Build", states: ["working"] }),
        terminal({ name: "Permissions", states: ["blocked"] }),
        terminal({ name: "Mixed error", states: ["error", "working"] }),
        terminal({ name: "Mixed completed", states: ["done", "working"] }),
        terminal({ name: "Mixed waiting", states: ["error", "blocked", "done"] }),
        terminal({ name: "Idle", states: ["idle"] }),
        terminal({ name: "Completed", states: ["done"] }),
        terminal({ name: "Failed", states: ["error"] }),
        terminal({ name: "Empty summary", states: [] }),
        terminal({ name: "Unreported" }),
      ]),
    ],
  ]);

  expect(
    programWarningTerminalNames({
      deviceId,
      repoRootPath: application.path,
      workspaces: [application],
      statuses,
    }),
  ).toEqual(["Build", "Permissions", "Mixed error", "Mixed completed", "Mixed waiting"]);
});

test("previously reported working and waiting programs still warn when their status is stale or offline", () => {
  const statuses = new Map<string, WorkspaceStatus>([
    [
      `${deviceId}/${application.id}`,
      {
        terminals: [
          terminal({ name: "Earlier build", states: ["working"], current: false }),
          terminal({ name: "Earlier approval", states: ["blocked"], current: false }),
        ],
        stale: true,
        offline: true,
      },
    ],
  ]);

  expect(
    programWarningTerminalNames({
      deviceId,
      repoRootPath: application.path,
      workspaces: [application],
      statuses,
    }),
  ).toEqual(["Earlier build", "Earlier approval"]);
});

test("a notice without program status does not imply a program is working or waiting", () => {
  const report: ReceivedReport = {
    type: "terminal.notice",
    deviceId,
    workspaceId: application.id,
    sessionId: "Earlier notice",
    name: "Earlier notice",
    noticeId: "permission-notice",
    receivedAt: Date.parse("2026-12-15T08:00:00Z"),
    reportedAt: Date.parse("2026-12-15T08:00:00Z"),
    notice: { state: "blocked", title: "Earlier permission request", body: "Approve the command?" },
  };

  const statuses = new Map<string, WorkspaceStatus>([
    [
      `${deviceId}/${application.id}`,
      workspaceStatus([
        terminal({ name: "Earlier notice", report }),
        terminal({ name: "Completed with notice", states: ["done"], report }),
      ]),
    ],
  ]);

  expect(
    programWarningTerminalNames({
      deviceId,
      repoRootPath: application.path,
      workspaces: [application],
      statuses,
    }),
  ).toEqual([]);
});

test("only terminals on this device in known equal, enclosing, or enclosed workspaces warn", () => {
  const projects: Workspace = { id: "projects", name: "Projects", path: "/projects" };

  const library: Workspace = {
    id: "library",
    name: "Library",
    path: "/projects/application/packages/library",
  };

  const sibling: Workspace = {
    id: "application-backup",
    name: "Backup",
    path: "/projects/application-backup",
  };

  const statuses = new Map<string, WorkspaceStatus>([
    [
      `${deviceId}/${projects.id}`,
      workspaceStatus([
        terminal({ name: "Parent workspace", workspaceId: projects.id, states: ["working"] }),
      ]),
    ],
    [
      `${deviceId}/${application.id}`,
      workspaceStatus([terminal({ name: "Repository workspace", states: ["blocked"] })]),
    ],
    [
      `${deviceId}/${library.id}`,
      workspaceStatus([
        terminal({ name: "Nested workspace", workspaceId: library.id, states: ["working"] }),
      ]),
    ],
    [
      `${deviceId}/${sibling.id}`,
      workspaceStatus([
        terminal({ name: "Sibling workspace", workspaceId: sibling.id, states: ["working"] }),
      ]),
    ],
    [
      `other-device/${application.id}`,
      workspaceStatus([
        terminal({ name: "Other device", device: "other-device", states: ["working"] }),
      ]),
    ],
    [
      `${deviceId}/removed-workspace`,
      workspaceStatus([
        terminal({
          name: "Unknown workspace",
          workspaceId: "removed-workspace",
          states: ["working"],
        }),
      ]),
    ],
  ]);

  expect(
    programWarningTerminalNames({
      deviceId,
      repoRootPath: application.path,
      workspaces: [projects, application, library, sibling],
      statuses,
      os: "linux",
    }),
  ).toEqual(["Parent workspace", "Repository workspace", "Nested workspace"]);
});

test.each<{
  scenario: string;
  os?: AgentEnvironment["os"];
  repositoryRoot: string;
  workspaceRoot: string;
  related: boolean;
}>([
  {
    scenario: "equal Unix paths with trailing separators",
    os: "linux",
    repositoryRoot: "/projects/application///",
    workspaceRoot: "/projects/application/",
    related: true,
  },
  {
    scenario: "Unix filesystem root contains the repository",
    os: "linux",
    repositoryRoot: "/projects/application",
    workspaceRoot: "/",
    related: true,
  },
  {
    scenario: "a repository at the Unix root contains a workspace",
    os: "linux",
    repositoryRoot: "/",
    workspaceRoot: "/projects/application/",
    related: true,
  },
  {
    scenario: "Unix case differs",
    os: "linux",
    repositoryRoot: "/projects/Application",
    workspaceRoot: "/projects/application",
    related: false,
  },
  {
    scenario: "macOS case differs",
    os: "macos",
    repositoryRoot: "/projects/Application",
    workspaceRoot: "/projects/application",
    related: false,
  },
  {
    scenario: "Unix backslashes are literal filename characters",
    os: "linux",
    repositoryRoot: "/projects/application",
    workspaceRoot: "/projects/application\\library",
    related: false,
  },
  {
    scenario: "unknown OS does not fold path case",
    repositoryRoot: "/projects/Application",
    workspaceRoot: "/projects/application",
    related: false,
  },
  {
    scenario: "Windows separators and case differ",
    os: "windows",
    repositoryRoot: "C:\\Projects\\Application\\",
    workspaceRoot: "c:/projects/application",
    related: true,
  },
  {
    scenario: "Windows workspace encloses the repository",
    os: "windows",
    repositoryRoot: "C:\\Projects\\Application",
    workspaceRoot: "c:/PROJECTS/",
    related: true,
  },
  {
    scenario: "Windows repository contains a workspace",
    os: "windows",
    repositoryRoot: "C:/Projects/Application",
    workspaceRoot: "c:\\projects\\application\\library\\",
    related: true,
  },
  {
    scenario: "Windows drive root encloses the repository",
    os: "windows",
    repositoryRoot: "C:\\Projects\\Application",
    workspaceRoot: "c:\\",
    related: true,
  },
  {
    scenario: "a repository at the Windows drive root contains a workspace",
    os: "windows",
    repositoryRoot: "C:/",
    workspaceRoot: "c:\\Projects\\Application",
    related: true,
  },
  {
    scenario: "Windows drive letters differ",
    os: "windows",
    repositoryRoot: "C:\\Projects\\Application",
    workspaceRoot: "D:/Projects/Application",
    related: false,
  },
  {
    scenario: "Windows path prefix ends inside a directory name",
    os: "windows",
    repositoryRoot: "C:\\Projects\\Application",
    workspaceRoot: "c:/projects/application-backup",
    related: false,
  },
  {
    scenario: "Windows network share contains the repository",
    os: "windows",
    repositoryRoot: "\\\\Server\\Share\\Application",
    workspaceRoot: "//server/share/",
    related: true,
  },
  {
    scenario: "Windows network share names only share a prefix",
    os: "windows",
    repositoryRoot: "\\\\server\\share\\application",
    workspaceRoot: "//server/share-backup",
    related: false,
  },
])("path matching: $scenario", ({ os, repositoryRoot, workspaceRoot, related }) => {
  const statuses = new Map<string, WorkspaceStatus>([
    [
      `${deviceId}/${application.id}`,
      workspaceStatus([terminal({ name: "Build", states: ["working"] })]),
    ],
  ]);

  expect(
    programWarningTerminalNames({
      deviceId,
      repoRootPath: repositoryRoot,
      workspaces: [{ ...application, path: workspaceRoot }],
      statuses,
      os,
    }),
  ).toEqual(related ? ["Build"] : []);
});

test("all qualifying terminal names retain the existing workspace and terminal order", () => {
  const library: Workspace = {
    id: "library",
    name: "Library",
    path: "/projects/application/packages/library",
  };

  const statuses = new Map<string, WorkspaceStatus>([
    [
      `${deviceId}/${library.id}`,
      workspaceStatus([
        terminal({ name: "Library permissions", workspaceId: library.id, states: ["blocked"] }),
        terminal({ name: "Library build", workspaceId: library.id, states: ["working"] }),
      ]),
    ],
    [
      `${deviceId}/${application.id}`,
      workspaceStatus([
        terminal({ name: "Application tests", states: ["working"] }),
        terminal({ name: "Application review", states: ["blocked"] }),
        terminal({ name: "Application packaging", states: ["working"] }),
      ]),
    ],
  ]);

  expect(
    programWarningTerminalNames({
      deviceId,
      repoRootPath: application.path,
      workspaces: [application, library],
      statuses,
    }),
  ).toEqual([
    "Library permissions",
    "Library build",
    "Application tests",
    "Application review",
    "Application packaging",
  ]);
});
