import { mkdirSync, renameSync } from "node:fs";
import { access, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { type HereLocation, type Workspace } from "@kiteline/shared/protocol";
import { workspaceIdentity } from "@kiteline/shared/terminal/node";
import { Agent } from "../src/agent.js";
import { testConfig } from "./support/config.js";
import {
  terminalDirectory,
  removeTerminalDirectory,
} from "../../terminal-recorder/test/support/terminal.js";

interface Project {
  agent: Agent;
  workspace: Workspace;
  here: HereLocation;
  output: string;
}

async function project(): Promise<Project> {
  const data = await terminalDirectory();
  const config = testConfig(data);

  const agent = new Agent(config, {
    deviceId: "here-test",
    deviceToken: "local",
    server: "https://localhost",
  });

  onTestFinished(async (): Promise<void> => {
    try {
      await agent.close();
    } finally {
      await removeTerminalDirectory(data);
    }
  });

  await mkdir(config.runDir);
  const directory = join(data, "project", "sub folder");

  await mkdir(directory, { recursive: true });
  const workspace = await agent.metadata.add(join(data, "project"));

  const here: HereLocation = {
    connectionId: "test",
    directory: { path: await realpath(directory), identity: workspaceIdentity(directory) },
    workspaceIdentity: workspaceIdentity(workspace.path),
  };

  return { agent, workspace, here, output: join(data, "received.json") };
}

const program = join(import.meta.dirname, "support/here-program.mjs");
const exitCode = 23;

test("here starts the exact executable and argv in a subdirectory and retains its exit", async (): Promise<void> => {
  const { agent, workspace, here, output } = await project();
  const workspaceId = workspace.id;
  const args = ["two words", "", "中文", "quotes \" and '", "$HOME", ";", "--name"];
  const signal = new AbortController().signal;

  const session = await agent.sessions.create(
    {
      workspaceId,
      here,
      program: { executable: process.execPath, args: [program, output, String(exitCode), ...args] },
    },
    signal,
  );

  await expect
    .poll(() => agent.sessions.snapshot({ workspaceId, sessionId: session.id }), { timeout: 5_000 })
    .toMatchObject({
      reason: "ended",
      explicit: false,
      exitCode,
    });

  expect(JSON.parse(await readFile(output, "utf8"))).toEqual({
    directory: here.directory.path,
    args,
  });
});

test.skipIf(process.platform === "win32")(
  "here follows symlinks before .. in explicit paths and ordered PATH lookups",
  async (): Promise<void> => {
    const { agent, workspace, here } = await project();
    const directory = here.directory.path;
    const workspaceId = workspace.id;
    const signal = new AbortController().signal;

    await mkdir(join(directory, "deep", "nested"), { recursive: true });
    await symlink("deep/nested", join(directory, "linker"));
    await symlink("/bin/sh", join(directory, "deep", "program"));
    await symlink(process.execPath, join(directory, "program"));
    await writeFile(join(directory, "deep", "nested", "program"), "", { mode: 0o600 });

    vi.stubEnv("PATH", ["deep/nested", "linker/..", ".", process.env.PATH].join(delimiter));

    onTestFinished((): void => {
      vi.unstubAllEnvs();
    });

    for (const executable of ["./linker/../program", "program"]) {
      const session = await agent.sessions.create(
        { workspaceId, here, program: { executable, args: ["-c", "exit 0"] } },
        signal,
      );

      await expect
        .poll(() => agent.sessions.snapshot({ workspaceId, sessionId: session.id }), {
          timeout: 5_000,
        })
        .toMatchObject({ reason: "ended", exitCode: 0 });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "here rejects a missing component before .. without running a namesake",
  async (): Promise<void> => {
    const { agent, workspace, here, output } = await project();

    await symlink(process.execPath, join(here.directory.path, "program"));

    const starting = agent.sessions.create(
      {
        workspaceId: workspace.id,
        here,
        program: {
          executable: "./missing/../program",
          args: [program, output, String(exitCode)],
        },
      },
      new AbortController().signal,
    );

    await expect(starting).rejects.toMatchObject({ code: "not_found" });
    await expect(access(output)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

test("here rejects a subdirectory replaced while starting the executable", async (): Promise<void> => {
  const { agent, workspace, here, output } = await project();

  const starting = agent.sessions.create(
    {
      workspaceId: workspace.id,
      here,
      program: { executable: process.execPath, args: [program, output, String(exitCode)] },
    },
    new AbortController().signal,
  );

  renameSync(here.directory.path, join(workspace.path, "moved"));
  mkdirSync(here.directory.path);

  await expect(starting).rejects.toMatchObject({ outcome: "failed" });
  await expect(access(output)).rejects.toMatchObject({ code: "ENOENT" });
});

test.skipIf(process.platform === "win32")(
  "here can reconnect after a launch folder moves, but refuses an old or new selection on a replaced root",
  async (): Promise<void> => {
    const { agent, workspace, here } = await project();

    const session = await agent.sessions.create(
      { workspaceId: workspace.id, here },
      new AbortController().signal,
    );

    renameSync(here.directory.path, join(workspace.path, "moved"));
    mkdirSync(here.directory.path);

    expect(agent.sessions.channelStartTarget(session.id, here)).toEqual(
      agent.sessions.channelStartTarget(session.id),
    );

    renameSync(workspace.path, join(workspace.path, "..", "previous-tree"));
    mkdirSync(workspace.path);

    expect(() => agent.sessions.channelStartTarget(session.id, here)).toThrow(
      "Directory moved or replaced",
    );

    const replacement: string = workspaceIdentity(workspace.path);

    expect(() =>
      agent.sessions.channelStartTarget(session.id, {
        connectionId: here.connectionId,
        workspaceIdentity: replacement,
      }),
    ).toThrow("Terminal workspace moved or replaced");
  },
);
