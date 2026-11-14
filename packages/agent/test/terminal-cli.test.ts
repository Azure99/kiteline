import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";
import { OperationError } from "@kiteline/shared/protocol";
import { serverFixture } from "../../server/test/fixture.js";
import { help } from "../../cli/src/options.js";
import { terminalScreen } from "../../cli/test/support/terminal-screen.js";
import { Agent } from "../src/agent.js";
import { LocalServer, localRequest } from "../src/local.js";
import { testConfig } from "./support/config.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function cli(root: string, ...args: string[]) {
  return cliWithEnv(root, {}, ...args);
}

function cliWithEnv(root: string, env: NodeJS.ProcessEnv, ...args: string[]) {
  return promisify(execFile)(process.execPath, [resolve("packages/agent/dist/main.js"), ...args], {
    env: {
      ...process.env,
      KITELINE_WORKSPACE_ID: undefined,
      KITELINE_SESSION_ID: undefined,
      ...env,
      KITELINE_AGENT_HOME: root,
      KITELINE_AGENT_RUN_DIR: join(root, "run"),
    },
  });
}

test.each([
  ...["list", "new", "end", "snapshot", "send", "wait"].map((command) => ({
    args: ["terminal", command, "--bogus"],
    message: "Unknown option '--bogus'",
  })),
  { args: ["workspace", "list", "--bogus"], message: "Unknown option '--bogus'" },
  { args: ["workspace", "list", "extra"], message: "Unexpected argument 'extra'" },
  { args: ["workspace"], message: "Usage: kiteline-agent workspace list" },
  { args: ["workspace", "foo"], message: "Usage: kiteline-agent workspace list" },
  { args: ["workspace", "foo", "--help"], message: "Usage: kiteline-agent workspace list" },
  {
    args: ["workspace", "list", "--help", "--bogus"],
    message: "Unknown option '--help'",
  },
  { args: ["workspace", "list", "--", "--help"], message: "Unexpected argument '--help'" },
  { args: ["terminal", "list", "--workspace"], message: "argument missing" },
  { args: ["terminal", "list", "--workspace", ""], message: "Invalid workspace" },
  { args: ["terminal", "new"], message: "Invalid workspace" },
  {
    args: ["terminal", "new", "--workspace", "workspace", "--shortcut", ""],
    message: "Invalid shortcut",
  },
  { args: ["terminal", "end"], message: "Usage: kiteline-agent terminal end SESSION_ID" },
  { args: ["terminal", "end", "one", "two"], message: "terminal end SESSION_ID" },
  { args: ["terminal", "end", ""], message: "Invalid session id" },
  { args: ["terminal"], message: "Usage: kiteline-agent terminal list/new/end/snapshot/send/wait" },
  {
    args: ["terminal", "bogus"],
    message: "Usage: kiteline-agent terminal list/new/end/snapshot/send/wait",
  },
])("local CLI usage errors exit 2 for $args", async ({ args, message }) => {
  const root = await mkdtemp("/var/tmp/kiteline-terminal-cli-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const failure = await cli(root, ...args).catch((error: unknown) => error);
  expect(failure).toMatchObject({
    code: 2,
    stdout: "",
    stderr: expect.stringMatching(/^invalid_argument: /),
  });
  expect(failure).toHaveProperty("stderr", expect.stringContaining(message));
});

test.each(
  [
    ["snapshot", "--bogus"],
    ["snapshot", "--tail=bad"],
    ["snapshot", "--if-changed", "not-json"],
    ["send", "--key", "Enter", "--enter"],
    ["wait", "--state", "bogus"],
    ["wait", "--state", "done", "--contains", "x"],
  ].map((tail) => ({ tail })),
)(
  "local and remote observation usage errors have identical JSON and exit 2 for $tail",
  async ({ tail }) => {
    const root = await mkdtemp("/var/tmp/kiteline-terminal-cli-");
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const args = ["terminal", ...tail, "--json"];
    const local = await cli(root, ...args).catch(
      (error: { code: number; stdout: string; stderr: string }) => error,
    );
    expect(local).toMatchObject({
      code: 2,
      stdout: expect.stringContaining('"error":{"code":"invalid_argument"'),
      stderr: "",
    });
    await expect(
      promisify(execFile)(process.execPath, [resolve("packages/cli/dist/main.js"), ...args], {
        cwd: root,
        env: {
          ...process.env,
          KITELINE_CLI_HOME: join(root, "remote"),
          KITELINE_URL: undefined,
          KITELINE_TOKEN: undefined,
        },
      }),
    ).rejects.toMatchObject({ code: 2, stdout: local.stdout, stderr: "" });
  },
);

test.each(
  [
    ["workspace", "list"],
    ["terminal", "list"],
    ["terminal", "new", "--workspace", "workspace"],
    ["terminal", "end", "session"],
    ...[["snapshot"], ["send", "--text", "input"], ["wait"]].map((tail) => [
      "terminal",
      ...tail,
      "--workspace",
      "workspace",
      "--session",
      "session",
      "--json",
    ]),
  ].map((args) => ({ args })),
)("local commands still exit 1 when the agent is not running for $args", async ({ args }) => {
  const root = await mkdtemp("/var/tmp/kiteline-terminal-cli-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await expect(cli(root, ...args)).rejects.toMatchObject({ code: 1 });
});

test("terminal commands create without a TTY and no longer expose local attach", async () => {
  const server = await serverFixture();
  cleanups.push(server.close);
  const root = await mkdtemp("/var/tmp/kiteline-terminal-cli-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = testConfig(root);
  await mkdir(config.runDir);
  const binding = server.store.newBinding();
  const identity = { ...server.store.bind(binding.code, "CLI test"), server: server.origin };
  const agent = new Agent(config, identity);
  cleanups.push(() => agent.close());
  const workspace = await agent.metadata.add(root);
  await agent.start();
  const run = (...args: string[]) => cli(root, ...args);

  expect(await run("workspace", "list")).toMatchObject({
    stdout: `${workspace.id}\t${workspace.name}\t${workspace.path}\n`,
    stderr: "",
  });
  const created = await run("terminal", "new", "--workspace", workspace.id);
  expect(created.stdout).toMatch(/^[a-f0-9]{16}\n$/);
  expect(created.stderr).toBe("");
  const id = created.stdout.trim();
  expect((await run("terminal", "list")).stdout).toContain(`${id}\t${workspace.id}\t`);
  const target = ["--workspace", workspace.id, "--session", id];
  const snapshot = JSON.parse(
    (await run("terminal", "snapshot", ...target, "--json")).stdout,
  ).result;
  expect(snapshot.reason).toBe("full");
  const sent = JSON.parse(
    (
      await run(
        "terminal",
        "send",
        ...target,
        "--text",
        "printf '%s\\n' KITE''LINE_CLI_READY",
        "--enter",
        "--if-input",
        `${snapshot.input.epoch}:${snapshot.input.inputSeq}`,
        "--json",
      )
    ).stdout,
  ).result;
  expect(sent.input.inputSeq).toBe(snapshot.input.inputSeq + 1);
  const observed = JSON.parse(
    (
      await run(
        "terminal",
        "wait",
        ...target,
        "--contains",
        "KITELINE_CLI_READY",
        "--timeout-ms",
        "5000",
        "--json",
      )
    ).stdout,
  ).result;
  expect(observed.reason).toBe("matched");
  expect(
    observed.snapshot.screen.some((line: { text: string }) =>
      line.text.includes("KITELINE_CLI_READY"),
    ),
  ).toBe(true);

  await expect(
    run("terminal", "new", "--workspace", workspace.id, "--no-attach"),
  ).rejects.toMatchObject({
    code: 2,
    stdout: "",
    stderr: expect.stringMatching(/^invalid_argument: .*--no-attach.*\n$/),
  });
  expect(agent.sessions.list().sessions.map((session) => session.id)).toEqual([id]);
  await expect(run("attach", id)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("Usage: kiteline-agent"),
  });
  await expect(localRequest(config, "terminal.attach", { sessionId: id })).rejects.toMatchObject({
    code: "unsupported",
  });
  await run("terminal", "end", id);
  expect((await run("terminal", "list")).stdout).toBe("");
}, 15000);

test("local CLI reports unknown results and retains only a returned session ID", async () => {
  const root = await mkdtemp("/var/tmp/kiteline-terminal-cli-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = testConfig(root);
  await mkdir(config.runDir);
  const local = new LocalServer(config, async (method) => {
    if (method === "sessions.create")
      throw new OperationError("io_error", "Create confirmation lost", "unknown", {
        sessionId: "created-session",
      });
    if (method === "sessions.end")
      throw new OperationError("io_error", "End confirmation lost", "unknown");
    throw new OperationError("invalid_argument", "Workspace request rejected", "failed");
  });
  cleanups.push(() => local.close());
  await local.start();
  await expect(cli(root, "terminal", "new", "--workspace", "workspace")).rejects.toMatchObject({
    code: 3,
    stdout: "",
    stderr: "io_error: Create confirmation lost (sessionId=created-session)\n",
  });
  await expect(cli(root, "terminal", "end", "argument-session")).rejects.toMatchObject({
    code: 3,
    stdout: "",
    stderr: "io_error: End confirmation lost\n",
  });
  await expect(cli(root, "workspace", "list")).rejects.toMatchObject({
    code: 1,
    stdout: "",
    stderr: "invalid_argument: Workspace request rejected\n",
  });
});

test("local observations return JSON failures with their outcome and error details", async () => {
  const root = await mkdtemp("/var/tmp/kiteline-terminal-cli-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = testConfig(root);
  await mkdir(config.runDir);
  let unknownSendCalls = 0;
  const local = new LocalServer(config, async (method, params) => {
    if (method === "sessions.snapshot" || method === "sessions.wait")
      throw new OperationError("not_found", "Terminal session was not found", "failed");
    if (params.ifInput)
      throw new OperationError(
        "conflict",
        "Terminal input position has changed",
        "failed",
        undefined,
        {
          input: { epoch: "e", inputSeq: 4 },
        },
      );
    unknownSendCalls++;
    throw new OperationError("io_error", "Send confirmation lost", "unknown");
  });
  cleanups.push(() => local.close());
  await local.start();
  const target = ["--workspace", "workspace", "--session", "session", "--json"];
  for (const { args, code, reply } of [
    {
      args: ["snapshot"],
      code: 1,
      reply: {
        outcome: "failed",
        error: { code: "not_found", message: "Terminal session was not found" },
      },
    },
    {
      args: ["send", "--text", "input", "--if-input", "e:3"],
      code: 1,
      reply: {
        outcome: "failed",
        error: {
          code: "conflict",
          message: "Terminal input position has changed",
          details: { input: { epoch: "e", inputSeq: 4 } },
        },
      },
    },
    {
      args: ["wait"],
      code: 1,
      reply: {
        outcome: "failed",
        error: { code: "not_found", message: "Terminal session was not found" },
      },
    },
    {
      args: ["send", "--text", "input"],
      code: 3,
      reply: {
        outcome: "unknown",
        error: { code: "io_error", message: "Send confirmation lost" },
      },
    },
  ])
    await expect(cli(root, "terminal", ...args, ...target)).rejects.toMatchObject({
      code,
      stdout: JSON.stringify(reply) + "\n",
      stderr: "",
    });
  expect(unknownSendCalls).toBe(1);
  await expect(cli(root, "terminal", "wait", ...target, "--timeout-ms", "0")).rejects.toMatchObject(
    {
      code: 2,
      stdout: expect.stringContaining('"error":{"code":"invalid_argument"'),
      stderr: "",
    },
  );
  await expect(cli(root, "terminal", "list", "--json")).rejects.toMatchObject({
    code: 2,
    stdout: "",
    stderr: expect.stringMatching(/^invalid_argument: .*--json.*\n$/),
  });
  await expect(cli(root, "terminal", "snapshot", "--", "--json")).rejects.toMatchObject({
    code: 2,
    stdout: "",
    stderr: expect.stringMatching(/^invalid_argument: /),
  });
});

test("local observations explain missing targets with complete sentences", async () => {
  const root = await mkdtemp("/var/tmp/kiteline-terminal-cli-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  for (const { args, message } of [
    {
      args: ["snapshot"],
      message: "A workspace is required. Use --workspace or KITELINE_WORKSPACE_ID.",
    },
    {
      args: ["snapshot", "--workspace", "workspace"],
      message: "A session is required. Use --session or KITELINE_SESSION_ID.",
    },
    {
      args: ["send", "--workspace", "workspace", "--text", "input"],
      message: "Send requires an explicit --session.",
    },
  ])
    await expect(cli(root, "terminal", ...args, "--json")).rejects.toMatchObject({
      code: 2,
      stdout:
        JSON.stringify({ outcome: "failed", error: { code: "invalid_argument", message } }) + "\n",
      stderr: "",
    });
});

test("local CLI formats configuration failures before opening IPC", async () => {
  const root = await mkdtemp("/var/tmp/kiteline-terminal-cli-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "config.json"), JSON.stringify({ shell: "relative" }));
  await expect(cli(root, "workspace", "list")).rejects.toMatchObject({
    code: 1,
    stdout: "",
    stderr: "invalid_argument: Shell must be an absolute path\n",
  });
  await expect(
    cli(root, "terminal", "snapshot", "--workspace", "w", "--session", "s", "--json"),
  ).rejects.toMatchObject({
    code: 1,
    stdout:
      JSON.stringify({
        outcome: "failed",
        error: { code: "invalid_argument", message: "Shell must be an absolute path" },
      }) + "\n",
    stderr: "",
  });
  await expect(cli(root, "terminal", "list", "--bogus")).rejects.toMatchObject({
    code: 2,
    stdout: "",
    stderr: expect.stringMatching(/^invalid_argument: Unknown option '--bogus'/),
  });
  await expect(cli(root, "terminal", "snapshot", "--json")).rejects.toMatchObject({
    code: 2,
    stdout: expect.stringContaining('"error":{"code":"invalid_argument"'),
    stderr: "",
  });
});

test.each(
  [undefined, "new", "end", "list", "snapshot", "send", "wait"].map((command) => ({
    command,
  })),
)(
  "terminal $command help does not require valid config or a running agent",
  async ({ command }) => {
    const root = await mkdtemp("/var/tmp/kiteline-terminal-cli-");
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, "config.json"), JSON.stringify({ shell: "relative" }));
    const args = ["terminal", ...(command ? [command] : []), "--help"];
    const reply = await cli(root, ...args);
    expect(reply.stderr).toBe("");
    expect(reply.stdout).toContain(command ? `terminal ${command}` : "local terminal access");
  },
);

test.each(
  [
    ["workspace", "--help"],
    ["workspace", "list", "--help"],
  ].map((args) => ({ args })),
)("$args returns the existing local terminal overview without reading config", async ({ args }) => {
  const root = await mkdtemp("/var/tmp/kiteline-terminal-cli-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "config.json"), "{broken JSON");
  expect(await cli(root, ...args)).toEqual({ stdout: help("", "local"), stderr: "" });
});

test("invalid terminal help options are usage errors before reading config", async () => {
  const root = await mkdtemp("/var/tmp/kiteline-terminal-cli-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "config.json"), "{broken JSON");
  await expect(cli(root, "terminal", "--help", "--bogus")).rejects.toMatchObject({
    code: 2,
    stdout: "",
    stderr: expect.stringMatching(/^invalid_argument: Unknown option '--bogus'/),
  });
});

test("local observations default pane identity while send requires an explicit session", async () => {
  const root = await mkdtemp("/var/tmp/kiteline-terminal-cli-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = testConfig(root);
  await mkdir(config.runDir);
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const screen = terminalScreen(2, {
    input: { epoch: "e", inputSeq: 3 },
    cols: 6,
    rows: 2,
    cursor: { x: 3, y: 1, visible: true },
    screen: [
      { text: "first", wrapped: false },
      { text: "last", wrapped: true },
    ],
  });
  const local = new LocalServer(config, async (method, params) => {
    calls.push({ method, params });
    if (method === "sessions.snapshot") return { reason: "full", ...screen };
    if (method === "sessions.wait") return { reason: "quiet", snapshot: screen };
    if (method === "sessions.send")
      return { before: { epoch: "e", seq: 2 }, input: { epoch: "e", inputSeq: 4 } };
    if (method === "sessions.list") return { sessions: [] };
    if (method === "sessions.create") return { id: "created" };
    throw new Error(`Unexpected method: ${method}`);
  });
  cleanups.push(() => local.close());
  await local.start();
  const run = (...args: string[]) =>
    cliWithEnv(
      root,
      {
        KITELINE_WORKSPACE_ID: "pane-workspace",
        KITELINE_SESSION_ID: "pane-session",
      },
      "terminal",
      ...args,
    );
  const snapshot = await run("snapshot");
  expect(snapshot.stdout).toBe("first\nlast\n");
  expect(snapshot.stderr).toContain('position={"epoch":"e","seq":2,"tail":null,"attrs":false}');
  const matched = await run("wait", "--contains", "firstlast", "--json");
  expect(JSON.parse(matched.stdout).result.reason).toBe("matched");
  await run("wait", "--quiet-ms", "12", "--json");
  await expect(run("send", "--text", "wrong")).rejects.toMatchObject({
    code: 2,
    stderr: expect.stringMatching(/^invalid_argument: /),
  });
  expect(calls.filter((call) => call.method === "sessions.send")).toHaveLength(0);
  await run("send", "--session", "chosen", "--text", "right", "--if-input", "e:3", "--json");
  await run("list");
  await run("new", "--shortcut", "codex");
  expect(calls).toEqual([
    {
      method: "sessions.snapshot",
      params: { workspaceId: "pane-workspace", sessionId: "pane-session" },
    },
    {
      method: "sessions.snapshot",
      params: { workspaceId: "pane-workspace", sessionId: "pane-session" },
    },
    {
      method: "sessions.wait",
      params: { workspaceId: "pane-workspace", sessionId: "pane-session", quietMs: 12 },
    },
    {
      method: "sessions.send",
      params: {
        workspaceId: "pane-workspace",
        sessionId: "chosen",
        input: { type: "text", text: "right" },
        ifInput: { epoch: "e", inputSeq: 3 },
      },
    },
    { method: "sessions.list", params: {} },
    { method: "sessions.create", params: { workspaceId: "pane-workspace", shortcutId: "codex" } },
  ]);
  await run("snapshot", "--workspace", "explicit", "--session", "other", "--json");
  expect(calls.at(-1)).toEqual({
    method: "sessions.snapshot",
    params: { workspaceId: "explicit", sessionId: "other" },
  });
}, 15000);

test("local state waits preserve matching records and explicit history gaps", async () => {
  const root = await mkdtemp("/var/tmp/kiteline-terminal-cli-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = testConfig(root);
  await mkdir(config.runDir);
  const snapshot = terminalScreen(5);
  const record = { id: "", state: "done", appearanceSeq: 4 };
  const gap = { reason: "gap", snapshot, retainedAfter: { epoch: "e", seq: 3 } };
  const calls: unknown[] = [];
  const local = new LocalServer(config, async (method, params) => {
    calls.push({ method, params });
    return calls.length === 1 ? { reason: "matched", snapshot, record } : gap;
  });
  cleanups.push(() => local.close());
  await local.start();
  const args = [
    "terminal",
    "wait",
    "--workspace",
    "w",
    "--session",
    "s",
    "--state",
    "done,error",
    "--after",
    "e:1",
  ];
  const matched = await cli(root, ...args, "--json");
  expect(JSON.parse(matched.stdout).result).toEqual({ reason: "matched", snapshot, record });
  const missing = await cli(root, ...args);
  expect(missing.stdout).toBe("");
  expect(missing.stderr).toContain("reason=gap");
  expect(missing.stderr).toContain('retainedAfter={"epoch":"e","seq":3}');
  expect(calls).toEqual(
    Array.from({ length: 2 }, () => ({
      method: "sessions.wait",
      params: {
        workspaceId: "w",
        sessionId: "s",
        mode: "state",
        states: ["done", "error"],
        after: { epoch: "e", seq: 1 },
        timeoutMs: expect.any(Number),
      },
    })),
  );
});
