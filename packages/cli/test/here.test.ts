import { spawn } from "node:child_process";
import { mkdir, rmdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { parse } from "@kiteline/shared/node/cli";
import { limits, type SessionRow } from "@kiteline/shared/protocol";
import { ptyBridgeBinary } from "@kiteline/shared/terminal/node";
import { Agent } from "../../agent/src/agent.js";
import { testConfig } from "../../agent/test/support/config.js";
import { serverFixture } from "../../server/test/fixture.js";
import {
  removeTerminalDirectory,
  terminalDirectory,
} from "../../terminal-recorder/test/support/terminal.js";

test("here preserves all arguments after the separator and never accepts remote defaults", (): void => {
  const command = ["--help", "中文", 'a"b', "--json", "", "--"];

  expect(parse(["here", "--name", "Work", "--", "node", ...command])).toMatchObject({
    command: "here",
    name: "Work",
    program: { executable: "node", args: command },
  });

  expect(parse(["here", "--", "/tools/assistant"])).toMatchObject({ name: "assistant" });

  for (const args of [["--"], ["node"], ["--device", "other"], ["--json"], ["--name", "x"]]) {
    expect(() => parse(["here", ...args])).toThrow();
  }
});

const promptTimeout = { timeout: 5_000 };

interface LocalProject {
  path: string;
  env: NodeJS.ProcessEnv;
  current(): SessionRow | undefined;
}

async function runningProject(): Promise<LocalProject> {
  const server = await serverFixture();

  onTestFinished(server.close);
  const root = await terminalDirectory();

  onTestFinished(() => removeTerminalDirectory(root));
  const config = testConfig(root);
  const device = server.store.bind(server.store.newBinding().code, "Local");
  const agent = new Agent(config, { ...device, server: server.origin });

  onTestFinished(() => agent.close());
  const path = join(root, "project");

  await mkdir(path);
  await mkdir(config.runDir);
  await writeFile(join(path, ".kiteline.json"), JSON.stringify({ device: "other-device" }));
  await agent.start();

  await expect
    .poll(
      () => server.app.connections.devices().find((item) => item.id === device.deviceId)?.status,
      promptTimeout,
    )
    .toBe("online");

  const workspace = await agent.metadata.add(path);

  const session = await agent.sessions.create(
    {
      workspaceId: workspace.id,
      name: "Review",
      command:
        'printf "\\033]9;Review draft\\007READY\\n" && read answer && test "$answer" = FINISH && exit 23',
    },
    new AbortController().signal,
  );

  function current(): SessionRow | undefined {
    return server.app.connections
      .roster(device.deviceId)
      .sessions?.find((row) => row.id === session.id);
  }

  await expect.poll(current, promptTimeout).toMatchObject({ pendingNotice: { state: "notice" } });
  expect(current()?.status).toBeUndefined();
  const access = server.store.createCredential("Here", [device.deviceId], null);

  return {
    path,
    current,
    env: {
      ...process.env,
      TERM: "xterm-256color",
      KITELINE_AGENT_HOME: root,
      KITELINE_AGENT_RUN_DIR: config.runDir,
      KITELINE_URL: server.origin,
      KITELINE_TOKEN: access.token,
    },
  };
}

const frameHeaderBytes = 5;
const frameLengthOffset = 1;

async function selectAndSend(
  project: LocalProject,
  action: "cancel" | "detach" | "finish",
  beforeSelection?: () => Promise<void>,
): Promise<{ output: string; code: number | null }> {
  const terminal = spawn(
    ptyBridgeBinary,
    [
      "80",
      "24",
      String(limits.dataChunkBytes),
      String(limits.terminalPendingBytes),
      process.execPath,
      resolve("packages/cli/dist/main.js"),
      "here",
    ],
    { cwd: project.path, env: project.env },
  );

  const closed = new Promise<number | null>((resolve, reject) => {
    terminal.once("error", reject);
    terminal.once("close", resolve);
  });

  let output = "";

  terminal.stdout.on("data", (chunk: Buffer): void => {
    output += chunk.toString();
  });

  function send(text: string): void {
    const payload = Buffer.from(text);
    const header = Buffer.alloc(frameHeaderBytes);

    header.write("I");
    header.writeUInt32BE(payload.length, frameLengthOffset);
    terminal.stdin.write(Buffer.concat([header, payload]));
  }

  try {
    await expect.poll(() => output, promptTimeout).toContain("press Enter to cancel");
    expect(output).toContain("Review");
    expect(output).toContain("Notice");
    expect(output).toContain("last output:");
    expect(output).not.toContain("last output: unknown");

    await beforeSelection?.();
    if (action === "cancel") {
      send("\r");
    } else {
      send("1\r");
      await expect.poll(() => output, promptTimeout).toContain("READY");
      send(action === "detach" ? "\x02d" : "FINISH\r");
    }

    await expect.poll(() => terminal.exitCode, promptTimeout).not.toBeNull();

    return { code: await closed, output };
  } finally {
    if (terminal.exitCode === null) {
      terminal.kill("SIGTERM");
      await closed;
    }
  }
}

test.skipIf(process.platform !== "linux")(
  "here resumes after the calling folder disappears, marks a visit on display and returns the program's exit code",
  { timeout: 15_000 },
  async (): Promise<void> => {
    const project = await runningProject();
    const cancelled = await selectAndSend(project, "cancel");

    expect(cancelled.code).toBe(0);
    expect(project.current()?.viewed).toBeUndefined();
    const subdirectory: string = join(project.path, "build");

    await mkdir(subdirectory);

    const { code: detachCode, output: detachedOutput } = await selectAndSend(
      { ...project, path: subdirectory },
      "detach",
      (): Promise<void> => rmdir(subdirectory),
    );

    expect(detachCode).toBe(0);
    expect(detachedOutput).toContain("Reconnect: kiteline here");
    expect(project.current()?.viewed).toBe("visited");
    const ended = await selectAndSend(project, "finish");

    expect(ended.code).toBe(23);
    expect(ended.output).toContain("exit code: 23");
  },
);
