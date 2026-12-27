import { execFile, spawn, type PromiseWithChild } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { shellQuote, powershellQuote } from "@kiteline/shared/template";
import { afterEach, assert, expect, test } from "vitest";
import type { sessionResult } from "@kiteline/shared/node/cli";
import {
  AppError,
  OperationError,
  parseScreenOptions,
  parseScreenWait,
  parseTerminalTimeoutMs,
  type KitelineError,
  type RpcResult,
  type Session,
  type SessionRoster,
  type SessionRow,
  type TerminalEndedResult,
} from "@kiteline/shared/protocol";
import { serverFixture } from "../../server/test/fixture.js";
import { terminalScreen } from "../../cli/test/support/terminal-screen.js";
import { Agent } from "../src/agent.js";
import { LocalServer, localRequest } from "../src/local.js";
import { startObservation } from "../../terminal-recorder/test/support/observation.js";
import { testConfig } from "./support/config.js";
import {
  terminalDirectory,
  removeTerminalDirectory,
  terminalShell,
  terminalCommand,
} from "../../terminal-recorder/test/support/terminal.js";

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
}, 60000);

async function directory(): Promise<string> {
  const root = await terminalDirectory();

  cleanups.push(() => removeTerminalDirectory(root));

  return root;
}

function cli(
  root: string,
  ...args: string[]
): PromiseWithChild<{ stdout: string; stderr: string }> {
  return promisify(execFile)(process.execPath, [resolve("packages/agent/dist/main.js"), ...args], {
    env: {
      ...process.env,
      KITELINE_WORKSPACE_ID: undefined,
      KITELINE_SESSION_ID: undefined,
      KITELINE_AGENT_HOME: root,
      KITELINE_AGENT_RUN_DIR: join(root, "run"),
    },
  });
}

async function ipc(handler: ConstructorParameters<typeof LocalServer>[1]): Promise<string> {
  const root = await directory();
  const config = testConfig(root, { shell: terminalShell });

  await mkdir(config.runDir);
  const local = new LocalServer(config, handler);

  cleanups.push(() => local.close());
  await local.start();

  return root;
}

const localConnectionMessage =
  "Cannot reach the local agent. It may be stopped or using a different OS user or run directory. Check with the device owner.";

test.each([
  ["terminal", "snapshot", "--workspace", "w", "--session", "s"],
  ["terminal", "wait", "--workspace", "w", "--session", "s"],
  ["terminal", "send", "--workspace", "w", "--session", "s", "--text", "x"],
  ["terminal", "end", "--workspace", "w", "--session", "s"],
  ["terminal", "list", "--workspace", "w"],
  ["terminal", "create", "--workspace", "w"],
  ["targets"],
  ["workspace", "list"],
  ["shortcuts", "list"],
])("local %j reports an unavailable agent without claiming a missing target", async (...args) => {
  const root = await directory();
  const failure = await cli(root, ...args, "--json").catch((error: unknown) => error);

  if (!(failure instanceof Error) || !("stdout" in failure)) {
    throw failure;
  }

  expect(failure).toMatchObject({ code: 1, stderr: "" });
  const reply = JSON.parse(String(failure.stdout));

  expect(reply.outcome).toBe("failed");

  expect(reply.error).toMatchObject({
    code: "offline",
    message: localConnectionMessage,
  });

  expect(reply.verification).toContain("kiteline-agent");
  expect(reply.error.message).not.toContain("ENOENT");
});

test.each(["snapshot", "wait", "send", "end"])(
  "local %s classifies a socket closed after accepting the request",
  async (command) => {
    const root = await directory();
    const config = testConfig(root, { shell: terminalShell });

    await mkdir(config.runDir);
    let accepted!: () => void;

    const received = new Promise<void>((resolve) => {
      accepted = resolve;
    });

    const local = new LocalServer(config, async (_method, _params, signal) => {
      accepted();

      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });

    cleanups.push(() => local.close());
    await local.start();
    const args = ["terminal", command, "--workspace", "w", "--session", "s", "--json"];

    if (command === "send") {
      args.push("--text", "x");
    }

    const pending = cli(root, ...args).catch((error: unknown) => error);

    await received;
    await local.close();
    const failure = await pending;

    if (!(failure instanceof Error) || !("stdout" in failure)) {
      throw failure;
    }

    const reply = JSON.parse(String(failure.stdout));
    const writes = command === "send" || command === "end";

    expect(failure).toMatchObject({ code: writes ? 3 : 1 });

    expect(reply).toMatchObject({
      outcome: writes ? "unknown" : "failed",
      error: {
        code: "offline",
        message: localConnectionMessage,
      },
      verification: expect.stringContaining("kiteline-agent terminal"),
    });

    expect(reply.error.message).not.toContain("socket hang up");
  },
);

test("local maintenance commands report an offline connection and retain the doctor report", async () => {
  const root = await directory();
  const scheduled = await cli(root, "schedule", "list", "--json").catch((error: unknown) => error);

  if (!(scheduled instanceof Error) || !("stdout" in scheduled)) {
    throw scheduled;
  }

  expect(scheduled).toMatchObject({ code: 1, stderr: "" });

  expect(JSON.parse(String(scheduled.stdout))).toMatchObject({
    outcome: "failed",
    error: {
      code: "offline",
      message: localConnectionMessage,
    },
  });

  const diagnostic = await cli(root, "doctor", "--json").catch((error: unknown) => error);

  if (typeof diagnostic !== "object" || diagnostic === null || !("stdout" in diagnostic)) {
    throw diagnostic;
  }

  expect(JSON.parse(String(diagnostic.stdout))).toMatchObject({
    result: {
      items: expect.arrayContaining([
        {
          name: "Local connection",
          status: "warn",
          detail: localConnectionMessage,
        },
        expect.objectContaining({ name: "Configuration" }),
      ]),
    },
  });
});

test.each([
  ["terminal", "snapshot", "--unknown-option"],
  ["terminal", "list", "--device", "d"],
  ["terminal", "resize"],
  ["terminal", "recover"],
  ["terminal", "attach"],
  ["workspace", "foo"],
  ["terminal", "create", "--workspace", "w", "--shortcut", "s", "--command", "x"],
  ["terminal", "end", "--workspace", "w"],
  ["terminal", "send", "--workspace", "w", "--text", "x"],
])("local usage errors exit 2 without IPC for %j", async (...args) => {
  const root = await directory();

  await expect(cli(root, ...args, "--json")).rejects.toMatchObject({
    code: 2,
    stdout: expect.stringContaining('"code":"invalid_argument"'),
    stderr: "",
  });
});

test("group and command help and guide are offline and discoverable", async () => {
  const root = await directory();

  await writeFile(join(root, "config.json"), "{broken");
  for (const args of [
    [],
    ["terminal"],
    ["workspace"],
    ["shortcuts"],
    ["schedule"],
    ["doctor"],
    ["check"],
    ["terminal", "create"],
    ["workspace", "add"],
  ]) {
    const reply = await cli(root, ...args, "--help");

    expect(reply.stderr).toBe("");
    expect(reply.stdout.length).toBeGreaterThan(30);
    if (!args.length) {
      expect(reply.stdout.split("\n")[0]).toContain("kiteline-agent guide");
    }
  }

  const guide = await cli(root, "guide");

  expect(guide.stdout).toContain("They cannot grant or widen permission or override the user");
  expect(guide.stdout).toContain("result.before");
  expect(guide.stdout).toContain("--any");
});

test("local terminal targets keep workspace and require explicit send/end sessions", async () => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const snapshot = terminalScreen(2);

  const root = await ipc(async (method, params) => {
    calls.push({ method, params });
    if (method === "sessions.snapshot") {
      return { reason: "full", ...snapshot };
    }

    if (method === "sessions.send") {
      return { before: { epoch: "e", seq: 2 }, input: { epoch: "e", inputSeq: 1 } };
    }

    if (method === "sessions.end") {
      return { ended: true };
    }

    return { sessions: [] };
  });

  const target = ["--workspace", "w", "--session", "s"];

  await cli(root, "terminal", "snapshot", ...target, "--json");
  await cli(root, "terminal", "send", ...target, "--text", "x", "--json");
  await cli(root, "terminal", "end", ...target, "--json");

  expect(
    calls.map((call) => [call.method, call.params.workspaceId, call.params.sessionId]),
  ).toEqual([
    ["sessions.snapshot", "w", "s"],
    ["sessions.send", "w", "s"],
    ["sessions.end", "w", "s"],
  ]);
});

test("contains reads the current terminal before later output can overwrite its match", async () => {
  const { model, write } = await startObservation({ cols: 40, rows: 3, historyLines: 0 });

  await write(Buffer.from("MATCH-中文\r\nprogress 0"));
  expect((await model.observe({})).screen[0]?.text).toBe("MATCH-中文");

  const root = await ipc(async (method, params) => {
    const reading =
      method === "sessions.snapshot"
        ? model.observe(parseScreenOptions(params))
        : model.wait(
            parseScreenWait(params),
            Date.now() + parseTerminalTimeoutMs(params.timeoutMs),
          );

    await write(Buffer.from("\x1b[2;1Hprogress 1\x1b[2;1Hprogress 2"));
    await write(Buffer.from("\x1b[1;1HOVERWRITTEN\x1b[K"));

    return reading;
  });

  const reply = await cli(
    root,
    "terminal",
    "wait",
    "--workspace",
    "w",
    "--session",
    "s",
    "--contains",
    "MATCH-中文",
    "--timeout-ms",
    "1000",
    "--json",
  );

  const value = JSON.parse(reply.stdout);

  expect(value).toMatchObject({
    outcome: "succeeded",
    result: { reason: "matched" },
  });

  expect(value.result.snapshot.screen[0].text).toBe("MATCH-中文");
  expect((await model.observe({})).screen[0]?.text).toBe("OVERWRITTEN");
});

test("local contains accepts a long total budget without overflowing its initial request", async () => {
  const timeoutMs = Number.MAX_SAFE_INTEGER;

  const root = await ipc(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));

    return {
      reason: "full",
      ...terminalScreen(1, { screen: [{ text: "MATCH", wrapped: false }] }),
    };
  });

  const reply = await cli(
    root,
    "terminal",
    "wait",
    "--workspace",
    "w",
    "--session",
    "s",
    "--contains",
    "MATCH",
    "--timeout-ms",
    String(timeoutMs),
    "--json",
  );

  expect(JSON.parse(reply.stdout)).toMatchObject({
    outcome: "succeeded",
    result: { reason: "matched" },
  });

  expect(reply.stderr).toBe("");
});

const localSnapshotVerification: string =
  "kiteline-agent terminal snapshot --workspace w --session created --json";

test.each([
  {
    error: { code: "io_error", message: "Create confirmation lost" },
    options: [],
    sessionVerification: localSnapshotVerification,
  },
  {
    error: { code: "unsupported", message: "tmux configuration failed" },
    options: [],
    sessionVerification: localSnapshotVerification,
    verificationNote: "The program may have run. Check the results before trying again.",
  },
  {
    error: { code: "recording_unavailable", message: "Terminal recorder exited" },
    options: ["--wait", "--timeout-ms", "30000", "--tail", "40", "--attrs"],
    sessionVerification:
      "kiteline-agent terminal wait --workspace w --session created --timeout-ms 30000 --tail 40 --attrs --json",
  },
] as const)(
  "unconfirmed local terminal creation with $error.code and a session ID prints both checks",
  async ({
    error,
    options,
    sessionVerification,
    verificationNote,
  }: {
    error: KitelineError;
    options: readonly string[];
    sessionVerification: string;
    verificationNote?: string;
  }): Promise<void> => {
    const result: { sessionId: string } = { sessionId: "created" };

    const root: string = await ipc(async (): Promise<never> => {
      throw OperationError.from(error, "unknown", result);
    });

    const args: string[] = ["terminal", "create", "--workspace", "w", ...options];
    const list: string = "kiteline-agent terminal list --workspace w --json";

    const failure: unknown = await cli(root, ...args, "--json").catch(
      (error: unknown): unknown => error,
    );

    if (!(failure instanceof Error) || !("stdout" in failure)) {
      throw failure;
    }

    expect(failure).toMatchObject({ code: 3, stderr: "" });

    expect(JSON.parse(String(failure.stdout))).toEqual({
      outcome: "unknown",
      error,
      result,
      verification: list,
      sessionVerification,
      ...(verificationNote ? { verificationNote } : {}),
    });

    const lines: string[] = [
      `unknown [${error.code}] ${error.message}`,
      `result=${JSON.stringify(result)}`,
      `Verification command: ${list}`,
      `Session verification command: ${sessionVerification}`,
    ];

    if (verificationNote) {
      lines.push(verificationNote);
    }

    await expect(cli(root, ...args)).rejects.toMatchObject({
      code: 3,
      stdout: "",
      stderr: lines.join("\n") + "\n",
    });
  },
);

test("failed local requests with unavailable recording offer verification only for an existing session", async (): Promise<void> => {
  const error: KitelineError = {
    code: "recording_unavailable",
    message: "Terminal recorder exited",
  };

  const root: string = await ipc(async (): Promise<never> => {
    throw OperationError.from(error, "failed");
  });

  const args: string[] = ["terminal", "create", "--workspace", "w", "--wait"];

  await expect(cli(root, ...args)).rejects.toMatchObject({
    code: 1,
    stdout: "",
    stderr: `failed [${error.code}] ${error.message}\n`,
  });

  const snapshot: string[] = ["terminal", "snapshot", "--workspace", "w", "--session", "existing"];

  await expect(cli(root, ...snapshot)).rejects.toMatchObject({
    code: 1,
    stdout: "",
    stderr: expect.stringContaining(
      "Verification command: kiteline-agent terminal snapshot --workspace w --session existing --json",
    ),
  });
});

test("a local workspace error preserves the device error code", async (): Promise<void> => {
  const root: string = await ipc(async (): Promise<never> => {
    throw new OperationError("invalid_argument", "Rejected by device", "failed");
  });

  await expect(cli(root, "workspace", "list", "--json")).rejects.toMatchObject({
    code: 1,
    stdout: expect.stringContaining('"code":"invalid_argument"'),
    stderr: "",
  });
});

test.each(["wait", "create"])(
  "local %s stops waiting without a screen and prints a continuation",
  async (command: string): Promise<void> => {
    const sessionId: string = "pending";
    const timeoutMs: number = 500;
    const lateReplyMs: number = 2_000;
    const calls: string[] = [];

    const created: Pick<Session, "id" | "workspaceId" | "state" | "webStatus"> = {
      id: sessionId,
      workspaceId: "w",
      state: "running",
      webStatus: "available",
    };

    const root: string = await ipc(
      async (
        method: string,
        _params: Record<string, unknown>,
        signal: AbortSignal,
      ): Promise<typeof created | TerminalEndedResult> => {
        calls.push(method);
        if (method === "sessions.create") {
          return created;
        }

        await delay(lateReplyMs, undefined, { signal });

        return { reason: "ended", exitCode: 0, explicit: false };
      },
    );

    const options: string[] = command === "create" ? ["--wait"] : ["--session", sessionId];

    const failure: unknown = await cli(
      root,
      "terminal",
      command,
      "--workspace",
      "w",
      ...options,
      "--timeout-ms",
      String(timeoutMs),
    ).catch((error: unknown) => error);

    if (!(failure instanceof Error) || !("stderr" in failure)) {
      throw failure;
    }

    const outcome: string = command === "create" ? "partial" : "failed";

    expect(failure).toMatchObject({ code: 1, stdout: "" });
    expect(failure.stderr).toContain(`${outcome} [timeout]`);

    expect(failure.stderr).toContain(
      `Verification command: kiteline-agent terminal wait --workspace w --session ${sessionId} --timeout-ms ${timeoutMs}`,
    );

    if (command === "create") {
      expect(failure.stderr).toContain(`sessionId=${sessionId}`);
      expect(calls).toEqual(["sessions.create", "sessions.wait"]);
    }
  },
);

test("local exit wait can outlive a shorter configured IPC request timeout", async (): Promise<void> => {
  let attempts: number = 0;
  const timeoutMs: number = 3_000;

  const root: string = await ipc(
    async (
      _method: string,
      _params: Record<string, unknown>,
      signal: AbortSignal,
    ): Promise<TerminalEndedResult> => {
      attempts++;
      if (attempts === 1) {
        await delay(timeoutMs, undefined, { signal });
      }

      return { reason: "ended", exitCode: 7, explicit: false };
    },
  );

  const rpcTimeout: number = 100;

  await writeFile(join(root, "config.json"), JSON.stringify({ limits: { rpcTimeout } }));

  const reply: Awaited<ReturnType<typeof cli>> = await cli(
    root,
    "terminal",
    "wait",
    "--workspace",
    "w",
    "--session",
    "s",
    "--timeout-ms",
    String(timeoutMs),
    "--json",
  );

  expect(JSON.parse(reply.stdout)).toMatchObject({
    outcome: "succeeded",
    result: { reason: "ended", exitCode: 7 },
  });

  expect(attempts).toBe(2);
});

test("confirmed create retains its ID when observation fails", async () => {
  const calls: string[] = [];

  const root = await ipc(async (method) => {
    calls.push(method);
    if (method === "sessions.create") {
      return {
        id: "created",
        workspaceId: "w",
        name: "Build",
        state: "running",
        webStatus: "available",
      };
    }

    if (method === "sessions.wait") {
      throw new OperationError("io_error", "Actual observation fault", "failed");
    }

    throw new Error(`Unexpected request: ${method}`);
  });

  const failure = await cli(
    root,
    "terminal",
    "create",
    "--workspace",
    "w",
    "--command",
    "exit 7",
    "--wait",
    "--timeout-ms",
    "100",
    "--json",
  ).catch((error) => error);

  expect(failure.code).toBe(1);

  expect(JSON.parse(failure.stdout)).toMatchObject({
    outcome: "partial",
    error: { code: "io_error", message: "Actual observation fault" },
    result: { sessionId: "created" },
    verification: expect.stringContaining("--session created"),
  });

  expect(calls.filter((method) => method === "sessions.create")).toHaveLength(1);
});

test("create wait ignores reported done and returns actual exit 7 in text and JSON", async () => {
  let waits = 0;
  let finished = false;

  const ended = {
    reason: "ended",
    exitCode: 7,
    explicit: false,
    snapshotError: { code: "io_error", message: "Final screen unavailable" },
  };

  const root = await ipc(async (method) => {
    if (method === "sessions.create") {
      finished = false;

      return {
        id: "created",
        workspaceId: "w",
        name: "Build",
        state: "running",
        webStatus: "available",
      };
    }

    waits++;
    if (finished) {
      return ended;
    }

    finished = true;

    return {
      reason: "timeout",
      snapshot: terminalScreen(1, { programStatus: [{ id: "", state: "done" }] }),
    };
  });

  const args = ["terminal", "create", "--workspace", "w", "--command", "exit 7", "--wait"];
  const json = await cli(root, ...args, "--json");

  expect(JSON.parse(json.stdout)).toMatchObject({
    outcome: "succeeded",
    result: { sessionId: "created", ...ended },
  });

  const text = await cli(root, ...args);

  expect(text.stdout).toBe("");
  expect(text.stderr).toContain("sessionId=created");
  expect(text.stderr).toContain("snapshot=unavailable");
  expect(JSON.parse(json.stdout).result).not.toHaveProperty("session");
  expect(json.stderr).toContain("sessionId=created");
  expect(text.stderr).toContain("exitCode=7");
  expect(text.stderr).toContain('snapshotError={"code":"io_error"');
  expect(waits).toBe(4);
});

test.each(
  (["create", "wait"] as const).flatMap((command) =>
    (["initial", "wait"] as const).flatMap((source) =>
      [false, true].map((attrs) => ({ command, source, attrs })),
    ),
  ),
)(
  "local $command preserves $source confirmed exit when attrs=$attrs and later reads fail",
  async ({ command, source, attrs }) => {
    for (const structured of [true, false]) {
      const ended = {
        reason: "ended",
        exitCode: 7,
        explicit: false,
        snapshot: terminalScreen(2, { screen: [{ text: "CONFIRMED", wrapped: false }] }),
      };

      let delivered = false;
      let firstSegment = true;

      const root = await ipc(async (method) => {
        if (delivered) {
          throw new AppError("io_error", "Projection connection lost");
        }

        if (method === "sessions.create") {
          return { id: "created", workspaceId: "w", state: "running", webStatus: "available" };
        }

        if (source === "wait" && firstSegment) {
          firstSegment = false;

          return {
            reason: "timeout",
            snapshot: terminalScreen(1),
          };
        }

        delivered = true;

        return ended;
      });

      const reply = await cli(
        root,
        "terminal",
        command,
        "--workspace",
        "w",
        ...(command === "create" ? ["--command", "exit 7", "--wait"] : ["--session", "s"]),
        "--tail",
        "40",
        ...(attrs ? ["--attrs"] : []),
        ...(structured ? ["--json"] : []),
      );

      if (structured) {
        const value = JSON.parse(reply.stdout);

        expect(value).toMatchObject({
          outcome: "succeeded",
          result: { reason: "ended", exitCode: 7, explicit: false },
        });

        expect(value.result).not.toHaveProperty("session");
        expect(value.result.snapshot.screen[0].text).toBe("CONFIRMED");
        expect(value.result).not.toHaveProperty("snapshotError");
      } else {
        expect(reply.stderr).toContain("reason=ended");
        expect(reply.stderr).toContain("exitCode=7");
        expect(reply.stdout).toContain("CONFIRMED");
        expect(reply.stderr).not.toContain("snapshot=unavailable");
      }

      expect(delivered).toBe(true);
    }
  },
);

test("active agent checks workspace before ending, permits workspace registration and rejects extra local capabilities", async () => {
  const server = await serverFixture();

  cleanups.push(server.close);
  const root = await directory();
  const config = testConfig(root, { shell: terminalShell });

  await mkdir(config.runDir);
  const binding = server.store.newBinding();
  const identity = { ...server.store.bind(binding.code, "CLI test"), server: server.origin };
  const agent = new Agent(config, identity);

  cleanups.push(() => agent.close());
  await agent.start();
  const workspace = JSON.parse((await cli(root, "workspace", "add", root, "--json")).stdout).result;

  const created = JSON.parse(
    (await cli(root, "terminal", "create", "--workspace", workspace.id, "--json")).stdout,
  ).result;

  const target = ["--workspace", workspace.id, "--session", created.id];

  expect((await cli(root, "terminal", "list")).stdout).toContain("no status reported");

  const list = JSON.parse((await cli(root, "terminal", "list", "--json")).stdout).result;

  expect(list.sessions[0].programStatus).toBeNull();

  const sent = await cli(root, "terminal", "send", ...target, "--text", "echo ready");

  expect(sent.stdout).toContain("Input queued.");

  await expect(
    cli(root, "terminal", "end", "--workspace", "wrong", "--session", created.id, "--json"),
  ).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('"code":"not_found"') });

  expect(agent.sessions.list().sessions).toHaveLength(1);

  await expect(
    cli(root, "workspace", "remove", "--workspace", workspace.id, "--json"),
  ).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('"code":"busy"') });

  for (const method of [
    "sessions.resize",
    "sessions.recover",
    "terminal.attach",
    "settings.update",
    "shortcuts.remove",
  ]) {
    await expect(
      localRequest(config, method, { workspaceId: workspace.id, sessionId: created.id }),
    ).rejects.toMatchObject({ code: "unsupported" });
  }

  const shortcuts = JSON.parse((await cli(root, "shortcuts", "list", "--json")).stdout).result
    .shortcuts;

  expect(shortcuts.map((item: { id: string }) => item.id)).toContain("codex");
  await cli(root, "terminal", "end", ...target, "--json");
  const ended = JSON.parse((await cli(root, "terminal", "list", "--json")).stdout).result;

  expect(ended).toMatchObject({
    sessions: [],
    ended: [
      {
        id: created.id,
        workspaceId: workspace.id,
        name: created.name,
        explicit: true,
        endedAt: expect.any(Number),
      },
    ],
  });

  expect((await cli(root, "terminal", "list")).stdout).toContain("stopped  exit code:");

  await cli(root, "workspace", "remove", "--workspace", workspace.id, "--json");
  expect(agent.metadata.value.workspaces).toHaveLength(0);
}, 15000);

test("create timeout prints a session ID and a continuation command", async () => {
  const root = await ipc(async (method) => {
    if (method === "sessions.create") {
      return {
        id: "pending",
        workspaceId: "w",
        name: "Build",
        state: "running",
        webStatus: "available",
      };
    }

    await new Promise((resolve) => setTimeout(resolve, 10));

    return { reason: "timeout", snapshot: terminalScreen(1) };
  });

  const reply = await cli(
    root,
    "terminal",
    "create",
    "--workspace",
    "w",
    "--command",
    "sleep 10",
    "--wait",
    "--timeout-ms",
    "1",
  );

  expect(reply.stdout).not.toContain("sessionId=");
  expect(reply.stderr).toContain("sessionId=pending");
  expect(reply.stderr).toContain("reason=timeout");

  expect(reply.stderr).toContain(
    "Verification command: kiteline-agent terminal wait --workspace w --session pending --timeout-ms 1",
  );
});

test.each([
  { args: ["terminal", "create", "--workspace", "w"], code: 3, outcome: "unknown" },
  { args: ["terminal", "list"], code: 1, outcome: "failed" },
])(
  "an incomplete local success reply for $args uses the response-loss outcome",
  async ({ args, code, outcome }) => {
    const root = await ipc(async () => undefined);
    const reply = await cli(root, ...args, "--json").catch((error) => error);

    expect(reply.code).toBe(code);

    expect(JSON.parse(reply.stdout)).toMatchObject({
      outcome,
      error: { code: "io_error", message: "The RPC reply is incomplete" },
    });
  },
);

test("create accepts a long total wait and bounds each underlying RPC", async () => {
  const calls: Record<string, unknown>[] = [];

  const root = await ipc(async (method, params) => {
    if (method === "sessions.create") {
      return {
        id: "long",
        workspaceId: "w",
        name: "Check",
        state: "running",
        webStatus: "available",
      };
    }

    calls.push(params);

    return { reason: "ended", exitCode: 7, explicit: false };
  });

  const reply = await cli(
    root,
    "terminal",
    "create",
    "--workspace",
    "w",
    "--command",
    "exit 7",
    "--wait",
    "--timeout-ms",
    "60000",
    "--json",
  );

  expect(JSON.parse(reply.stdout).result).toMatchObject({ reason: "ended", exitCode: 7 });
  expect(calls[0]!.timeoutMs).toBeLessThanOrEqual(10000);
});

test("create timeout JSON includes the same executable continuation as text", async () => {
  const root = await ipc(async (method) => {
    if (method === "sessions.create") {
      return {
        id: "pending",
        workspaceId: "w",
        name: "Check",
        state: "running",
        webStatus: "available",
      };
    }

    await new Promise((resolve) => setTimeout(resolve, 10));

    return { reason: "timeout", snapshot: terminalScreen(1) };
  });

  const reply = await cli(
    root,
    "terminal",
    "create",
    "--workspace",
    "w",
    "--command",
    "sleep 1",
    "--wait",
    "--timeout-ms",
    "1",
    "--json",
  );

  expect(JSON.parse(reply.stdout)).toMatchObject({
    result: { sessionId: "pending", reason: "timeout" },
    verification:
      "kiteline-agent terminal wait --workspace w --session pending --timeout-ms 1 --json",
  });
});

test("unknown workspace mutations point to workspace list", async () => {
  const root = await ipc(async () => {
    throw new OperationError("io_error", "Confirmation lost", "unknown");
  });

  for (const args of [
    ["add", root],
    ["remove", "--workspace", "w"],
  ]) {
    const reply = await cli(root, "workspace", ...args, "--json").catch((error) => error);

    expect(reply.code).toBe(3);
    expect(JSON.parse(reply.stdout).verification).toBe("kiteline-agent workspace list --json");
  }
});

test.each(["local", "remote"] as const)(
  "%s printed continuations execute unchanged in text and JSON and retain the original wait options",
  async (entry) => {
    const server = await serverFixture();

    cleanups.push(server.close);
    const root = await directory();
    const config = testConfig(root, { shell: terminalShell });

    await mkdir(config.runDir);
    const binding = server.store.newBinding();

    const identity = {
      ...server.store.bind(binding.code, "Continuation test"),
      server: server.origin,
    };

    const agent = new Agent(config, identity);

    cleanups.push(() => agent.close());
    await agent.start();
    const workspace = await agent.metadata.add(root);

    await expect.poll(() => !!server.app.connections.online(identity.deviceId)).toBe(true);
    const { token } = server.store.createCredential("Continuation", [identity.deviceId], null);
    const bin = join(root, "bin");

    await mkdir(bin);
    for (const [launcher, packageName] of [
      ["kiteline-agent", "agent"],
      ["kiteline", "cli"],
    ] as const) {
      const main = resolve(`packages/${packageName}/dist/main.js`);

      if (process.platform === "win32") {
        await writeFile(
          join(bin, `${launcher}.ps1`),
          `& ${powershellQuote(process.execPath)} ${powershellQuote(main)} @args\nexit $LASTEXITCODE\n`,
        );
      } else {
        await writeFile(
          join(bin, launcher),
          `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(main)} "$@"\n`,
          { mode: 0o755 },
        );
      }
    }

    const env = {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      KITELINE_AGENT_HOME: root,
      KITELINE_AGENT_RUN_DIR: config.runDir,
      KITELINE_URL: server.origin,
      KITELINE_TOKEN: token,
      KITELINE_WORKSPACE_ID: undefined,
      KITELINE_SESSION_ID: undefined,
      NO_PROXY: "127.0.0.1",
      no_proxy: "127.0.0.1",
    };

    const main = resolve(`packages/${entry === "local" ? "agent" : "cli"}/dist/main.js`);

    for (const json of [false, true]) {
      const release = join(root, `finish-${json}`);

      const command = terminalCommand([
        process.execPath,
        "-e",
        "const fs = require('node:fs'); process.stdout.write('FIRST\\n\\x1b]7501;state=done\\x07'); setInterval(() => { if (fs.existsSync(process.argv[1])) { process.stdout.write('LAST\\n'); process.exit(7); } }, 20)",
        release,
      ]);

      const args = [
        "terminal",
        "create",
        "--workspace",
        workspace.id,
        "--command",
        command,
        "--wait",
        "--timeout-ms",
        "100",
        "--tail",
        "2",
        "--attrs",
      ];

      if (entry === "remote") {
        args.push("--device", identity.deviceId);
      }

      if (json) {
        args.push("--json");
      }

      let reply = await promisify(execFile)(process.execPath, [main, ...args], { env });

      expect(reply.stderr).toMatch(/sessionId=[^\r\n]+/);
      await writeFile(release, "finish");
      let continuations = 0;

      for (;;) {
        const value = json ? JSON.parse(reply.stdout) : undefined;

        const ended = json
          ? value.result.reason === "ended"
          : reply.stderr.includes("reason=ended\n");

        if (ended) {
          if (json) {
            expect(value.result.exitCode).toBe(7);
            expect(value.result).not.toHaveProperty("session");
            expect(JSON.stringify(value.result.snapshot)).toContain("LAST");
          } else {
            expect(reply.stderr).toContain("exitCode=7");
            expect(reply.stdout).toContain("LAST");
          }

          break;
        }

        const continuation: string | undefined = json
          ? value.verification
          : reply.stderr
              .split("\n")
              .find((line) => line.startsWith("Verification command: "))
              ?.slice("Verification command: ".length);

        expect(continuation).toBeDefined();
        if (!continuation) {
          throw new Error("Expected a printed continuation");
        }

        expect(continuation).toContain("--timeout-ms 100");
        expect(continuation).toContain("--tail 2");
        expect(continuation).toContain("--attrs");
        expect(continuation.includes("--json")).toBe(json);
        if (entry === "remote") {
          expect(continuation).toContain(`--device ${identity.deviceId}`);
        }

        continuations++;
        expect(continuations).toBeLessThan(15);

        reply =
          process.platform === "win32"
            ? await promisify(execFile)(
                "powershell.exe",
                ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", continuation],
                { env },
              )
            : await promisify(execFile)("/bin/sh", ["-c", continuation], { env });
      }

      expect(continuations).toBeGreaterThan(0);
    }

    for (const json of [false, true]) {
      const release = join(root, `interrupted-${json}`);

      const command = terminalCommand([
        process.execPath,
        "-e",
        "const fs = require('node:fs'); process.stdout.write('RUNNING\\n'); setInterval(() => { if (fs.existsSync(process.argv[1])) process.exit(9); }, 20)",
        release,
      ]);

      const args = [
        main,
        "terminal",
        "create",
        "--workspace",
        workspace.id,
        "--command",
        command,
        "--wait",
      ];

      if (entry === "remote") {
        args.push("--device", identity.deviceId);
      }

      if (json) {
        args.push("--json");
      }

      const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
      const closed = once(child, "close");

      cleanups.push(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }

        await closed;
      });

      let stdout = "";
      let stderr = "";

      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });

      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });

      const sessionId = await new Promise<string>((resolveCreated, rejectCreation) => {
        const existingId = /sessionId=([^\r\n]+)\n/.exec(stderr)?.[1];

        if (existingId) {
          resolveCreated(existingId);

          return;
        }

        const releaseListeners = (): void => {
          child.stderr.off("data", readCreatedId);
          child.off("close", closedWithoutId);
          child.off("error", failedBeforeId);
        };

        const readCreatedId = (): void => {
          const receivedId = /sessionId=([^\r\n]+)\n/.exec(stderr)?.[1];

          if (!receivedId) {
            return;
          }

          releaseListeners();
          resolveCreated(receivedId);
        };

        const closedWithoutId = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
          releaseListeners();

          rejectCreation(
            new Error(
              "CLI closed before printing its created session ID: " +
                JSON.stringify({ exitCode, signal, stdout, stderr }),
            ),
          );
        };

        const failedBeforeId = (error: Error): void => {
          releaseListeners();

          rejectCreation(
            new Error(
              "CLI failed before printing its created session ID: " +
                JSON.stringify({ stdout, stderr }),
              { cause: error },
            ),
          );
        };

        if (child.exitCode !== null || child.signalCode !== null) {
          closedWithoutId(child.exitCode, child.signalCode);

          return;
        }

        child.stderr.on("data", readCreatedId);
        child.once("close", closedWithoutId);
        child.once("error", failedBeforeId);
      });

      expect(stdout).toBe("");
      expect(child.exitCode).toBeNull();
      child.kill("SIGINT");
      await closed;
      expect(stdout).toBe("");
      expect(agent.sessions.list().sessions.some((session) => session.id === sessionId)).toBe(true);
      await writeFile(release, "finish");

      expect(
        await agent.sessions.wait({
          workspaceId: workspace.id,
          sessionId,
          mode: "exit",
          timeoutMs: 10000,
        }),
      ).toMatchObject({ reason: "ended", exitCode: 9 });
    }
  },
  60000,
);

test("local configuration failures exit 2 before attempting IPC", async () => {
  const root = await directory();

  await writeFile(join(root, "config.json"), JSON.stringify({ shell: "relative" }));

  await expect(cli(root, "workspace", "list", "--json")).rejects.toMatchObject({
    code: 2,
    stdout: expect.stringContaining('"message":"Shell must be an absolute path"'),
    stderr: "",
  });
});

test("terminal list and browser roster select the same report and retain the final notice", async (): Promise<void> => {
  const server = await serverFixture();

  cleanups.push(server.close);
  const root = await directory();
  const config = testConfig(root, { shell: terminalShell });

  await mkdir(config.runDir);

  const binding = server.store.newBinding();
  const identity = { ...server.store.bind(binding.code, "Terminal roster"), server: server.origin };
  const agent = new Agent(config, identity);

  cleanups.push(() => agent.close());
  await agent.start();
  const { id: workspaceId } = await agent.metadata.add(root);
  const { deviceId } = identity;
  const { token } = server.store.createCredential("Roster", [deviceId], null);
  const roster = (): SessionRoster => server.app.connections.roster(deviceId);

  await expect.poll(() => roster().sessions).toEqual([]);

  const command = terminalCommand([
    process.execPath,
    resolve("packages/agent/test/support/terminal-roster.mjs"),
  ]);

  const { id: sessionId } = await agent.sessions.create(
    { workspaceId, command },
    new AbortController().signal,
  );

  type TerminalList = ReturnType<typeof sessionResult>;

  const browserRow = (): SessionRow | undefined =>
    roster().sessions?.find((row) => row.id === sessionId);

  const listRemotely = async (): Promise<TerminalList> => {
    const args = ["terminal", "list", "--device", deviceId, "--workspace", workspaceId, "--json"];

    const result = await promisify(execFile)(
      process.execPath,
      [resolve("packages/cli/dist/main.js"), ...args],
      {
        cwd: root,
        env: {
          ...process.env,
          KITELINE_URL: server.origin,
          KITELINE_TOKEN: token,
          NO_PROXY: "127.0.0.1",
          no_proxy: "127.0.0.1",
        },
      },
    );

    const reply: { result: TerminalList } = JSON.parse(result.stdout);

    return reply.result;
  };

  await expect.poll(() => browserRow()?.status?.programId).toBe("child");
  const first = await listRemotely();
  const initial = first.sessions[0];

  assert.isDefined(initial);
  const { status, pendingNotice, lastOutputAt } = initial;

  expect(status).toEqual(browserRow()?.status);

  expect(status).toMatchObject({
    state: "blocked",
    app: "worker",
    programId: "child",
    body: "Approve the changes?",
    receivedAt: expect.any(Number),
    reportId: expect.any(String),
  });

  assert.isDefined(pendingNotice);
  expect(pendingNotice).toMatchObject({ state: "notice", body: "Review the plan" });
  assert.isDefined(lastOutputAt);
  expect(lastOutputAt).toEqual(expect.any(Number));
  const { stdout } = await cli(root, "terminal", "list", "--json");
  const { result: local }: { result: TerminalList } = JSON.parse(stdout);

  expect(local.sessions[0]?.lastNotice).toEqual(pendingNotice);
  expect(local.sessions[0]).not.toHaveProperty("pendingNotice");

  server.app.connections.activateReport(deviceId, workspaceId, sessionId, pendingNotice.reportId);
  const revision = roster().revision;

  const send = (text: string): Promise<RpcResult<"sessions.send">> =>
    agent.sessions.send({
      workspaceId,
      sessionId,
      input: { type: "text", text, enter: true },
    });

  const started = Date.now();

  await send("more");
  const after = await listRemotely();
  const session = after.sessions[0];

  assert.isDefined(session);
  expect(session.status).toEqual(status);
  expect(session).not.toHaveProperty("pendingNotice");
  expect(session.lastInputAt).toBeGreaterThanOrEqual(started);
  expect(session.lastOutputAt).toBeGreaterThan(lastOutputAt);

  expect(await agent.sessions.activity({ workspaceId, sessionId })).toEqual({
    lastInputAt: session.lastInputAt,
    lastOutputAt: session.lastOutputAt,
  });

  expect(roster().revision).toBe(revision);

  await send("build");
  await expect.poll(() => browserRow()?.reminder).toBe("notice");
  const running = browserRow();

  assert.isDefined(running);
  expect(running.status).toMatchObject({ state: "working", programId: "", app: "build" });
  expect(running.pendingNotice?.body).toBe("Check the build");
  const localBuild = await cli(root, "terminal", "list", "--json");
  const build: { result: TerminalList } = JSON.parse(localBuild.stdout);

  expect(build.result.sessions.at(0)?.status).toEqual(running.status);
  expect((await listRemotely()).sessions.at(0)?.status).toEqual(running.status);

  await send("done");
  await expect.poll(() => browserRow()?.status?.state).toBe("done");

  const completion = browserRow()?.status;

  assert.isDefined(completion);

  server.app.connections.viewSession({
    deviceId,
    workspaceId,
    sessionId,
    reportIds: [completion.reportId],
    viewed: "visited",
  });

  await send("notice");
  await expect.poll(() => browserRow()?.pendingNotice?.body).toBe("Check the result");
  expect(browserRow()?.reminder).toBe("notice");
  expect(browserRow()?.viewed).toBeUndefined();

  const reported = (await listRemotely()).sessions[0];
  const notice = reported?.pendingNotice;

  assert.isDefined(notice);
  expect(notice).toEqual(browserRow()?.pendingNotice);
  expect(browserRow()?.status).toEqual(completion);
  expect(reported?.status).toEqual(completion);
  expect(notice.body).toBe("Check the result");

  server.app.connections.activateReport(deviceId, workspaceId, sessionId, notice.reportId);
  expect(browserRow()).toMatchObject({ status: completion, viewed: "visited" });
  expect((await listRemotely()).sessions[0]?.status).toEqual(completion);

  await send("finish");
  await expect.poll(() => roster().ended, { timeout: 5000 }).toHaveLength(1);
  const final = await listRemotely();

  expect(final.sessions).toEqual([]);
  expect(roster().ended).toMatchObject(final.ended);
  expect(final.ended.at(0)?.status).toEqual(completion);
  expect(roster().ended?.[0]?.pendingNotice).toEqual(final.ended[0]?.lastNotice);
  const localExit = await cli(root, "terminal", "list");

  expect(localExit.stdout).toContain("Before exit  Done  main");
  expect(localExit.stdout).toContain("History  Notice");
  expect(localExit.stdout).not.toContain("Approve the changes?");

  expect(final.ended).toMatchObject([
    {
      id: sessionId,
      workspaceId,
      exitCode: 7,
      explicit: false,
      endedAt: expect.any(Number),
      lastNotice: { state: "notice", body: "Read the final report" },
    },
  ]);
}, 15000);
