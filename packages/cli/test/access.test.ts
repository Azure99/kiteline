import { tmpdir } from "node:os";
import { afterEach, expect, test } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { appVersion, limits, type Device, type KitelineError } from "@kiteline/shared/protocol";
import { waitReplyGraceMs } from "@kiteline/shared/node/cli";
import { ptyBridgeBinary } from "@kiteline/shared/terminal/node";
import { terminalScreen } from "./support/terminal-screen.js";

const remoteLauncher = process.platform === "win32" ? "kiteline.ps1" : "kiteline";

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function directory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "kiteline-cli-access-"));

  cleanups.push(() => rm(root, { recursive: true, force: true }));

  return root;
}

interface Request {
  method: string | undefined;
  path: string;
  authorization: string | undefined;
  origin: string | undefined;
  body: string;
}

async function fixture(handler: (request: Request, response: ServerResponse) => void) {
  const requests: Request[] = [];

  const server = createServer((request, response) => {
    let body = "";

    request.setEncoding("utf8");

    request.on("data", (part: string) => {
      body += part;
    });

    request.on("end", () => {
      const received = {
        method: request.method,
        path: new URL(request.url!, "http://localhost").pathname,
        authorization: request.headers.authorization,
        origin: request.headers.origin,
        body,
      };

      requests.push(received);
      handler(received, response);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );

  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

function json(response: ServerResponse, value: unknown, status = 200) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

const defaultProcessTimeoutMs: number = 3_000;

function cli(
  root: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    input?: string;
    keepStdinOpen?: boolean;
    tty?: boolean;
    closedOutput?: boolean;
    closedStderr?: boolean;
    processTimeoutMs?: number;
  } = {},
) {
  const env = { ...process.env };

  delete env.KITELINE_URL;
  delete env.KITELINE_TOKEN;
  const entry = [resolve("packages/cli/dist/main.js"), ...args];

  const child = spawn(
    options.tty ? ptyBridgeBinary : process.execPath,
    options.tty
      ? [
          "91",
          "29",
          String(limits.dataChunkBytes),
          String(limits.terminalPendingBytes),
          process.execPath,
          ...entry,
        ]
      : entry,
    {
      cwd: options.cwd ?? root,
      env: {
        ...env,
        KITELINE_CLI_HOME: join(root, "credentials"),
        NO_PROXY: "127.0.0.1",
        no_proxy: "127.0.0.1",
        ...options.env,
      },
      stdio: ["pipe", "pipe", "pipe"],
      timeout: options.processTimeoutMs ?? defaultProcessTimeoutMs,
      killSignal: options.tty ? "SIGTERM" : "SIGKILL",
    },
  );

  let stdout = "";
  let stderr = "";

  if (options.closedOutput) {
    child.stdout.destroy();
  } else {
    child.stdout.on("data", (part) => {
      stdout += part.toString();
    });
  }

  if (options.closedStderr) {
    child.stderr.destroy();
  } else {
    child.stderr.on("data", (part) => {
      stderr += part.toString();
    });
  }

  if (!options.keepStdinOpen && !options.tty) {
    child.stdin.end(options.input ?? "");
  }

  const closed = once(child, "close");

  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(options.tty ? "SIGTERM" : "SIGKILL");
    }

    await closed;
  });

  return closed.then(([code, signal]) => ({ code, signal, stdout, stderr }));
}

async function save(root: string, server: string, token = "saved-token") {
  await mkdir(join(root, "credentials"));
  const path = join(root, "credentials", "credentials.json");

  await writeFile(path, JSON.stringify({ server, token }) + "\n");

  return path;
}

const access = {
  kind: "cli",
  id: "credential-full-id",
  name: "CI access",
  deviceIds: ["device-full-id"],
  expiresAt: "2030-01-01T00:00:00.000Z",
};

const devices: Device[] = [
  {
    id: "device-full-id",
    name: "Shared name",
    status: "offline",
    lastSeenAt: "2026-10-13T00:00:00.000Z",
    snapshot: {
      schemaVersion: 1,
      revision: 12,
      workspaces: [{ id: "workspace-full-id", name: "Project", path: "/srv/project" }],
      shortcuts: [],
      settings: { historyLines: 100 },
    },
  },
  { id: "other-device-full-id", name: "Shared name", status: "online", lastSeenAt: null },
];

test("attach help is offline and JSON or redirected terminals fail before connecting", async () => {
  const root = await directory();
  const help = await cli(root, ["terminal", "attach", "--help"]);

  expect(help.code, help.stderr).toBe(0);
  expect(help.stdout).toContain("Ctrl+B d");
  const json = await cli(root, ["terminal", "attach", "--json"]);

  expect(json.code).toBe(2);

  expect(JSON.parse(json.stdout)).toMatchObject({
    error: { code: "invalid_argument", message: "terminal attach does not accept --json" },
  });

  const redirected = await cli(root, ["terminal", "attach"]);

  expect(redirected.code).toBe(2);
  expect(redirected.stderr).toContain("requires stdin and stdout TTYs");
});

test.skipIf(process.platform !== "linux")(
  "CLI attach reserves the selected session from a real TTY and reports rejection through main",
  async () => {
    const root = await directory();

    await writeFile(
      join(root, ".kiteline.json"),
      JSON.stringify({
        device: "saved-device",
        workspace: "saved-workspace",
        session: "saved-session",
      }),
    );

    const server = await fixture((_request, response) =>
      json(
        response,
        {
          error: { code: "permission_denied", message: "Attach rejected before streaming" },
        },
        403,
      ),
    );

    await save(root, server.url);
    for (const args of [[], ["--device", "chosen-device", "--session", "chosen-session"]]) {
      const reply = await cli(root, ["terminal", "attach", ...args], {
        tty: true,
        env: { TERM: "xterm-256color" },
      });

      expect(reply.signal, reply.stdout + reply.stderr).toBeNull();
      expect(reply.code, reply.stdout + reply.stderr).toBe(1);
      expect(reply.stdout).toContain("failed [permission_denied] Attach rejected before streaming");
      expect(reply.stderr).toBe("");
    }

    expect(server.requests.map((request) => request.path)).toEqual([
      "/api/devices/saved-device/channels",
      "/api/devices/chosen-device/channels",
    ]);

    expect(server.requests.map((request) => JSON.parse(request.body))).toEqual([
      {
        kind: "terminal.attach",
        params: {
          workspaceId: "saved-workspace",
          sessionId: "saved-session",
          mode: "tty",
          cols: 91,
          rows: 29,
          term: "xterm-256color",
        },
      },
      {
        kind: "terminal.attach",
        params: {
          workspaceId: "saved-workspace",
          sessionId: "chosen-session",
          mode: "tty",
          cols: 91,
          rows: 29,
          term: "xterm-256color",
        },
      },
    ]);
  },
);

test("prototype property names remain unknown even when help is requested", async () => {
  const root = await directory();

  for (const name of ["toString", "__proto__", "constructor"]) {
    const rejected = await cli(root, [name]);

    expect(rejected.code, rejected.stderr).toBe(2);
    expect(rejected.stderr).toContain(`Unknown command: ${name}`);
    const help = await cli(root, [name, "--help"]);

    expect(help.code, help.stderr).toBe(2);
    expect(help.stderr).toContain(`Unknown command: ${name}`);
    expect(help.stdout).not.toContain("[native code]");
  }
});

test("help and version work offline with no credentials and a corrupt cwd target", async () => {
  const root = await directory();

  await writeFile(join(root, ".kiteline.json"), "{");
  for (const args of [
    ["--help"],
    ["targets", "--help"],
    ["--version"],
    ["--version", "--session", "s"],
    ["--version", "--tail", "1e2", "--json"],
  ]) {
    const reply = await cli(root, args);

    expect(reply.code, reply.stderr).toBe(0);
    expect(reply.stderr).toBe("");
    if (args.includes("--version")) {
      expect(reply.stdout).toBe(`${appVersion}\n`);
    } else {
      expect(reply.stdout).toContain(
        args[0] === "targets" ? "List authorized devices" : "auth login",
      );
    }
  }

  const snapshotHelp = await cli(root, [
    "terminal",
    "snapshot",
    "--help",
    "--tail",
    "1e2",
    "--json",
  ]);

  expect(snapshotHelp.code, snapshotHelp.stderr).toBe(0);
  expect(snapshotHelp.stderr).toBe("");
  expect(snapshotHelp.stdout).toContain("terminal snapshot [--tail N]");
  expect(existsSync(join(root, "credentials"))).toBe(false);
});

test("help and version reject option syntax errors", async () => {
  const root = await directory();

  for (const args of [
    ["terminal", "snapshot", "--help", "--unknown", "--json"],
    ["terminal", "snapshot", "--help", "--json", "--tail"],
    ["--version", "--unknown", "--json"],
    ["--version", "--json", "--tail"],
  ]) {
    const reply = await cli(root, args);

    expect(reply.code).toBe(2);
    expect(JSON.parse(reply.stdout)).toMatchObject({ error: { code: "invalid_argument" } });
  }
});

test("non-TTY login without explicit stdin permission exits while its input stays open", async () => {
  const root = await directory();
  const server = await fixture((_request, response) => json(response, access));

  const reply = await cli(root, ["auth", "login", "--server", server.url, "--json"], {
    keepStdinOpen: true,
  });

  expect(reply.signal).toBeNull();
  expect(reply.code).toBe(2);

  expect(JSON.parse(reply.stdout)).toMatchObject({
    outcome: "failed",
    error: { code: "invalid_argument", message: expect.stringContaining("--token-stdin") },
  });

  expect(server.requests).toEqual([]);
  expect(existsSync(join(root, "credentials"))).toBe(false);
});

test.each(["", " \t\r\n"].flatMap((input) => [true, false].map((json) => ({ input, json }))))(
  "empty stdin login input=$input json=$json is a local usage error before any request",
  async ({ input, json: structured }) => {
    const root = await directory();
    const server = await fixture((_request, response) => json(response, access));

    const reply = await cli(
      root,
      ["auth", "login", "--server", server.url, "--token-stdin", ...(structured ? ["--json"] : [])],
      { input },
    );

    expect(reply.code).toBe(2);
    if (structured) {
      expect(JSON.parse(reply.stdout)).toEqual({
        outcome: "failed",
        error: { code: "invalid_argument", message: "Invalid token" },
      });

      expect(reply.stderr).toBe("");
    } else {
      expect(reply.stdout).toBe("");
      expect(reply.stderr).toBe("failed [invalid_argument] Invalid token\n");
    }

    expect(server.requests).toEqual([]);
    expect(existsSync(join(root, "credentials"))).toBe(false);
  },
);

test("explicit stdin verifies the token before saving private credentials", async () => {
  const root = await directory();
  const path = join(root, "credentials", "credentials.json");
  let savedDuringVerification: boolean | undefined;

  const server = await fixture((_request, response) => {
    savedDuringVerification = existsSync(path);
    json(response, access);
  });

  const reply = await cli(
    root,
    ["auth", "login", "--server", server.url, "--token-stdin", "--json"],
    { input: "  imported-token\n" },
  );

  expect(reply.code, reply.stderr).toBe(0);
  expect(savedDuringVerification).toBe(false);

  expect(server.requests).toMatchObject([
    { method: "GET", path: "/api/session", authorization: "Bearer imported-token" },
  ]);

  expect(JSON.parse(reply.stdout)).toMatchObject({
    outcome: "succeeded",
    result: { ...access, server: server.url, source: "file" },
  });

  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    server: server.url,
    token: "imported-token",
  });

  if (process.platform !== "win32") {
    expect((await stat(join(root, "credentials"))).mode & 0o777).toBe(0o700);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  }
});

test("connection failures explain the cause for API reads and downloads", async () => {
  const root = await directory();
  const server = createServer();

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );

  await save(root, `http://localhost:${port}`);
  await writeFile(join(root, ".kiteline.json"), JSON.stringify({ device: "d", workspace: "w" }));

  const status = await cli(root, ["auth", "status", "--json"], {
    env: { NO_PROXY: "localhost", no_proxy: "localhost" },
  });

  expect(status.code).toBe(1);
  expect(status.stderr).toBe("");

  expect(JSON.parse(status.stdout)).toMatchObject({
    outcome: "failed",
    error: { code: "io_error", message: expect.stringContaining("ECONNREFUSED") },
  });

  const output = join(root, "download.bin");

  const download = await cli(root, ["files", "download", "missing", "--output", output, "--json"], {
    env: { KITELINE_URL: `http://127.0.0.1:${port}`, KITELINE_TOKEN: "saved-token" },
  });

  expect(download.code).toBe(1);
  expect(download.stderr).toBe("");
  const reply = JSON.parse(download.stdout);

  expect(reply).toMatchObject({
    outcome: "failed",
    error: { code: "io_error", message: expect.stringContaining("ECONNREFUSED") },
  });

  expect(reply.error.message).toContain(`Download to ${JSON.stringify(output)} did not complete`);
  expect(await readFile(output)).toEqual(Buffer.alloc(0));
});

test("rejected imports preserve the existing saved credential", async () => {
  const root = await directory();

  const server = await fixture((request, response) => {
    if (request.authorization === "Bearer invalid-token") {
      json(response, { error: { code: "unauthenticated", message: "Token is invalid" } }, 401);
    } else {
      json(response, { kind: "agent", deviceId: "device-full-id" });
    }
  });

  const path = await save(root, server.url);
  const original = await readFile(path, "utf8");

  for (const [token, code] of [
    ["invalid-token", "unauthenticated"],
    ["agent-token", "permission_denied"],
  ]) {
    const reply = await cli(
      root,
      ["auth", "login", "--server", server.url, "--token-stdin", "--json"],
      { input: token },
    );

    expect(reply.code).toBe(1);
    expect(JSON.parse(reply.stdout)).toMatchObject({ outcome: "failed", error: { code } });
    expect(await readFile(path, "utf8")).toBe(original);
  }
});

test("environment credentials are paired, override disk, and logout preserves disk credentials", async () => {
  const root = await directory();

  await writeFile(join(root, ".kiteline.json"), "{");

  const server = await fixture((request, response) => {
    json(response, request.path === "/api/session" ? access : { ok: true });
  });

  const path = await save(root, "http://127.0.0.1:1");
  const original = await readFile(path, "utf8");

  for (const env of [{ KITELINE_URL: server.url }, { KITELINE_TOKEN: "env-token" }]) {
    const reply = await cli(root, ["auth", "status", "--json"], { env });

    expect(reply.code).toBe(2);
    expect(JSON.parse(reply.stdout)).toMatchObject({ error: { code: "invalid_argument" } });
  }

  expect(server.requests).toEqual([]);
  const env = { KITELINE_URL: server.url, KITELINE_TOKEN: "env-token" };
  const status = await cli(root, ["auth", "status", "--json"], { env });

  expect(status.code, status.stderr).toBe(0);

  expect(JSON.parse(status.stdout)).toMatchObject({
    result: { ...access, server: server.url, source: "environment" },
  });

  const logout = await cli(root, ["auth", "logout", "--json"], { env });

  expect(logout.code, logout.stderr).toBe(0);

  expect(JSON.parse(logout.stdout)).toMatchObject({
    result: { revoked: true, source: "environment" },
  });

  expect(server.requests).toMatchObject([
    { method: "GET", path: "/api/session", authorization: "Bearer env-token" },
    {
      method: "POST",
      path: "/api/logout",
      authorization: "Bearer env-token",
      origin: server.url,
    },
  ]);

  expect(await readFile(path, "utf8")).toBe(original);
});

test("logout revokes the saved credential and removes its file after success", async () => {
  const root = await directory();
  const server = await fixture((_request, response) => json(response, { ok: true }));
  const path = await save(root, server.url);
  const reply = await cli(root, ["auth", "logout", "--json"]);

  expect(reply.code, reply.stderr).toBe(0);

  expect(server.requests).toMatchObject([
    {
      method: "POST",
      path: "/api/logout",
      authorization: "Bearer saved-token",
      origin: server.url,
    },
  ]);

  expect(existsSync(path)).toBe(false);
});

test("targets preserves full IDs, paths, offline state, and snapshot provenance", async () => {
  const root = await directory();

  await writeFile(join(root, ".kiteline.json"), "{");
  const server = await fixture((_request, response) => json(response, { devices }));

  await save(root, server.url);
  const human = await cli(root, ["targets"]);

  expect(human.code, human.stderr).toBe(0);
  for (const text of [
    "device-full-id",
    "other-device-full-id",
    "workspace-full-id",
    "/srv/project",
    "offline",
    "device snapshot",
  ]) {
    expect(human.stdout).toContain(text);
  }

  expect(human.stderr).toBe("");
  const structured = await cli(root, ["targets", "--json"]);

  expect(structured.code).toBe(0);

  expect(JSON.parse(structured.stdout)).toMatchObject({
    outcome: "succeeded",
    result: {
      devices: [
        {
          id: "device-full-id",
          status: "offline",
          workspaceSource: "device_snapshot",
          workspaces: devices[0]!.snapshot!.workspaces,
        },
        { id: "other-device-full-id", status: "online" },
      ],
    },
  });
});

test("cwd target defaults are overridden per field for one call and ignore default session", async () => {
  const root = await directory();
  const path = join(root, ".kiteline.json");

  const original = JSON.stringify({
    device: "device-full-id",
    workspace: "workspace-full-id",
    session: "ignored-session-id",
  });

  await writeFile(path, original);

  const server = await fixture((request, response) => {
    json(
      response,
      request.path === "/api/devices"
        ? { devices }
        : { outcome: "succeeded", result: { sessions: [], ended: [] } },
    );
  });

  await save(root, server.url);
  for (const args of [
    ["terminal", "list", "--device", "overridden-device"],
    ["terminal", "list", "--workspace", "overridden-workspace"],
    ["terminal", "list"],
  ]) {
    const reply = await cli(root, [...args, "--json"]);

    expect(reply.code, reply.stdout + reply.stderr).toBe(0);
    expect(await readFile(path, "utf8")).toBe(original);
  }

  const calls = server.requests.filter((request) => request.path.endsWith("/rpc"));

  expect(calls.map((request) => request.origin)).toEqual(Array(3).fill(server.url));

  expect(calls.map((request) => [request.path, JSON.parse(request.body).params])).toEqual([
    ["/api/devices/overridden-device/rpc", { workspaceId: "workspace-full-id" }],
    ["/api/devices/device-full-id/rpc", { workspaceId: "overridden-workspace" }],
    ["/api/devices/device-full-id/rpc", { workspaceId: "workspace-full-id" }],
  ]);

  expect(calls.map((request) => JSON.parse(request.body).method)).toEqual([
    "sessions.list",
    "sessions.list",
    "sessions.list",
  ]);

  for (const args of [
    ["terminal", "list"],
    ["workspace", "list"],
  ]) {
    const reply = await cli(root, [...args, "--session", "explicit-session", "--json"]);

    expect(reply.code).toBe(2);
    expect(JSON.parse(reply.stdout)).toMatchObject({ error: { code: "invalid_argument" } });
  }

  expect(server.requests).toHaveLength(3);
});

test("create ignores a saved session but rejects an explicit session before requesting", async () => {
  const root = await directory();

  await writeFile(
    join(root, ".kiteline.json"),
    JSON.stringify({ device: "d", workspace: "w", session: "saved-session" }),
  );

  const session = {
    id: "created-session",
    workspaceId: "w",
    name: "Build",
    createdAt: "2026-10-28T00:00:00.000Z",
    historyLines: 100,
    state: "running",
    webStatus: "available",
  };

  const server = await fixture((_request, response) =>
    json(response, { outcome: "succeeded", result: session }),
  );

  await save(root, server.url);

  const created = await cli(root, [
    "terminal",
    "create",
    "--name",
    "Build",
    "--shortcut",
    "codex",
    "--json",
  ]);

  expect(created.code, created.stdout + created.stderr).toBe(0);
  expect(JSON.parse(created.stdout)).toEqual({ outcome: "succeeded", result: session });
  const { method, params } = JSON.parse(server.requests[0]!.body);

  expect({ method, params }).toEqual({
    method: "sessions.create",
    params: { workspaceId: "w", name: "Build", shortcutId: "codex" },
  });

  const rejected = await cli(root, ["terminal", "create", "--session", "explicit", "--json"]);

  expect(rejected.code).toBe(2);
  expect(JSON.parse(rejected.stdout)).toMatchObject({ error: { code: "invalid_argument" } });
  expect(server.requests).toHaveLength(1);
});

test("recover sends the selected session and preserves the returned recorder state", async () => {
  const root = await directory();

  await writeFile(
    join(root, ".kiteline.json"),
    JSON.stringify({ device: "d", workspace: "w", session: "saved-session" }),
  );

  const session = {
    id: "chosen-session",
    workspaceId: "w",
    name: "Build",
    createdAt: "2026-10-28T00:00:00.000Z",
    historyLines: 100,
    state: "running",
    webStatus: "unavailable",
  };

  const server = await fixture((_request, response) =>
    json(response, { outcome: "succeeded", result: session }),
  );

  await save(root, server.url);
  const reply = await cli(root, ["terminal", "recover", "--session", "chosen-session", "--json"]);

  expect(reply.code, reply.stdout + reply.stderr).toBe(0);
  expect(JSON.parse(reply.stdout)).toEqual({ outcome: "succeeded", result: session });
  expect(server.requests).toHaveLength(1);
  expect(server.requests[0]!.path).toBe("/api/devices/d/rpc");
  const { method, params } = JSON.parse(server.requests[0]!.body);

  expect({ method, params }).toEqual({
    method: "sessions.recover",
    params: { workspaceId: "w", sessionId: "chosen-session" },
  });
});

test("credentials precede cwd config and explicit targets still require valid cwd config", async () => {
  const root = await directory();

  await writeFile(join(root, ".kiteline.json"), "{");

  const args = [
    "terminal",
    "snapshot",
    "--device",
    "d",
    "--workspace",
    "w",
    "--session",
    "s",
    "--json",
  ];

  const missing = await cli(root, args);

  expect(missing.code).toBe(2);
  expect(JSON.parse(missing.stdout)).toMatchObject({ error: { code: "unauthenticated" } });
  const server = await fixture((_request, response) => json(response, {}));

  await save(root, server.url);
  const corrupt = await cli(root, args);

  expect(corrupt.code).toBe(2);

  expect(JSON.parse(corrupt.stdout)).toMatchObject({
    error: { code: "invalid_argument", message: expect.stringContaining("Invalid JSON in") },
  });

  expect(server.requests).toEqual([]);
});

test("UTF-8 BOM target defaults select the saved device and workspace", async () => {
  const root = await directory();
  const path = join(root, ".kiteline.json");

  const original = Buffer.from(
    "\uFEFF" + JSON.stringify({ device: "device-full-id", workspace: "workspace-full-id" }),
  );

  await writeFile(path, original);

  const server = await fixture((_request, response) =>
    json(response, { outcome: "succeeded", result: { sessions: [], ended: [] } }),
  );

  await save(root, server.url);

  const reply = await cli(root, ["terminal", "list", "--json"]);

  expect(reply.code, reply.stdout + reply.stderr).toBe(0);

  expect(JSON.parse(reply.stdout)).toEqual({
    outcome: "succeeded",
    result: { sessions: [], ended: [] },
  });

  expect(server.requests).toMatchObject([
    { path: "/api/devices/device-full-id/rpc", authorization: "Bearer saved-token" },
  ]);

  expect(JSON.parse(server.requests[0]!.body)).toMatchObject({
    method: "sessions.list",
    params: { workspaceId: "workspace-full-id" },
  });

  expect(await readFile(path)).toEqual(original);
});

test("a child cwd does not inherit its parent target defaults", async () => {
  const root = await directory();

  await writeFile(
    join(root, ".kiteline.json"),
    JSON.stringify({ device: "device-full-id", workspace: "workspace-full-id" }),
  );

  const child = join(root, "child");

  await mkdir(child);
  const server = await fixture((_request, response) => json(response, {}));

  await save(root, server.url);
  const reply = await cli(root, ["terminal", "list", "--json"], { cwd: child });

  expect(reply.code).toBe(2);
  expect(JSON.parse(reply.stdout)).toMatchObject({ error: { code: "invalid_argument" } });
  expect(server.requests).toEqual([]);
});

test("RPC failed, partial, and unknown results preserve their outcome, error, and result", async () => {
  const root = await directory();
  let outcome = "failed";

  const failure = {
    code: "device_offline",
    message: "Device is offline",
    details: { deviceId: "device-full-id" },
  };

  const result = { sessions: [], observed: true };

  const server = await fixture((_request, response) =>
    json(response, { outcome, error: failure, result }),
  );

  await save(root, server.url);
  for (const [value, code] of [
    ["failed", 1],
    ["partial", 1],
    ["unknown", 3],
  ] as const) {
    outcome = value;

    const reply = await cli(root, [
      "terminal",
      "list",
      "--device",
      "device-full-id",
      "--workspace",
      "workspace-full-id",
      "--json",
    ]);

    expect(reply.code, reply.stderr).toBe(code);

    expect(JSON.parse(reply.stdout)).toEqual({
      outcome: value,
      error: failure,
      result,
      ...(value !== "failed"
        ? {
            verification: `${remoteLauncher} terminal list --device device-full-id --workspace workspace-full-id --json`,
          }
        : {}),
    });

    expect(reply.stderr).toBe("");
  }
});

test.each([
  ["read", ["list"], 1, "failed"],
  ["write", ["resize", "--cols", "80", "--rows", "24"], 3, "unknown"],
  ["success read without result", ["list"], 1, "failed"],
  ["success write without result", ["end", "--session", "s"], 3, "unknown"],
] as const)(
  "an incomplete %s RPC envelope reports its response-loss outcome",
  async (_name, args, code, outcome) => {
    const root = await directory();

    await writeFile(
      join(root, ".kiteline.json"),
      JSON.stringify({ device: "d", workspace: "w", session: "s" }),
    );

    const server = await fixture((_request, response) =>
      json(response, _name.startsWith("success") ? { outcome: "succeeded" } : {}),
    );

    await save(root, server.url);
    const reply = await cli(root, ["terminal", ...args, "--json"]);

    expect(reply.code, reply.stdout + reply.stderr).toBe(code);
    expect(reply.signal).toBeNull();
    expect(reply.stderr).toBe("");

    expect(JSON.parse(reply.stdout)).toEqual({
      outcome,
      error: { code: "io_error", message: "The RPC reply is incomplete" },
      ...(outcome === "unknown"
        ? {
            verification: `${remoteLauncher} terminal snapshot --device d --workspace w --session s --json`,
          }
        : {}),
    });

    expect(server.requests).toHaveLength(1);
  },
);

test("malformed and disconnected remote reads exit as remote failures", async () => {
  const root = await directory();
  let disconnect = false;

  const server = await fixture((_request, response) => {
    if (disconnect) {
      response.destroy();
    } else {
      response.end("{");
    }
  });

  await save(root, server.url);
  for (const value of [false, true]) {
    disconnect = value;
    const reply = await cli(root, ["targets", "--json"]);

    expect(reply.code, reply.stderr).toBe(1);

    expect(JSON.parse(reply.stdout)).toMatchObject({
      outcome: "failed",
      error: { code: "io_error" },
    });

    expect(reply.stderr).toBe("");
  }
});

test("a disconnected logout reports unknown and retains the saved credential", async () => {
  const root = await directory();
  const server = await fixture((_request, response) => response.destroy());
  const path = await save(root, server.url);
  const original = await readFile(path, "utf8");
  const reply = await cli(root, ["auth", "logout", "--json"]);

  expect(reply.code, reply.stderr).toBe(3);

  expect(JSON.parse(reply.stdout)).toMatchObject({
    outcome: "unknown",
    error: { code: "io_error" },
  });

  expect(server.requests).toMatchObject([{ method: "POST", path: "/api/logout" }]);
  expect(await readFile(path, "utf8")).toBe(original);
});

test("terminal argument errors are local, finite, and do not consume stdin", async () => {
  const root = await directory();

  for (const args of [
    ["send", "--text", "a", "--paste", "b"],
    ["send", "--key", "Enter", "--enter"],
    ["send", "--key", "not-a-key"],
    ["send", "--text", "a", "--timeout-ms", "0"],
    ["wait", "--mode", "change"],
    ["wait", "--after", "epoch"],
    ["wait", "--mode", "change", "--after", "epoch:1", "--quiet-ms", "1"],
    ["resize", "--cols", "80"],
  ]) {
    const reply = await cli(root, ["terminal", ...args, "--json"], { keepStdinOpen: true });

    expect(reply.code, reply.stdout + reply.stderr).toBe(2);
    expect(reply.signal).toBeNull();
    expect(JSON.parse(reply.stdout)).toMatchObject({ error: { code: "invalid_argument" } });
  }
});

test("terminal condition epochs use 128 UTF-16 units before any HTTP request", async () => {
  const root = await directory();

  await writeFile(
    join(root, ".kiteline.json"),
    JSON.stringify({ device: "d", workspace: "w", session: "s" }),
  );

  const screen = {
    position: { epoch: "current", seq: 1 },
    input: { epoch: "current", inputSeq: 0 },
    cols: 80,
    rows: 24,
    active: "normal",
    cursor: { x: 0, y: 0, visible: true },
    synchronizedOutput: false,
    programStatus: [],
    screen: [],
  };

  let rejectRemote = false;

  const server = await fixture((request, response) => {
    const { method } = JSON.parse(request.body);

    if (rejectRemote) {
      return json(response, {
        outcome: "failed",
        error: { code: "invalid_argument", message: "Rejected by device" },
      });
    }

    let result: unknown;

    if (method === "sessions.snapshot") {
      result = { ...screen, reason: "full" };
    } else if (method === "sessions.send") {
      result = { before: { epoch: "current", seq: 1 }, input: screen.input };
    } else if (method === "sessions.resize") {
      result = { cols: 80, rows: 24 };
    } else {
      result = { reason: "reset", snapshot: screen };
    }

    json(response, { outcome: "succeeded", result });
  });

  await save(root, server.url);
  const epoch = "界".repeat(126) + "😀";

  const cases = [
    {
      args: (epoch: string) => [
        "send",
        "--session",
        "s",
        "--text",
        "Enter",
        "--if-input",
        `${epoch}:0002`,
      ],
      method: "sessions.send",
      condition: "ifInput",
    },
    {
      args: (epoch: string) => ["wait", "--after", `${epoch}:0002`],
      method: "sessions.wait",
      condition: "after",
    },
  ];

  for (const entry of cases) {
    const count = server.requests.length;
    const accepted = await cli(root, ["terminal", ...entry.args(epoch), "--json"]);

    expect(accepted.code, accepted.stdout + accepted.stderr).toBe(0);
    expect(server.requests).toHaveLength(count + 1);
    const request = JSON.parse(server.requests.at(-1)!.body);

    expect(request.method).toBe(entry.method);
    expect(request.params[entry.condition].epoch).toBe(epoch);
    if (entry.method === "sessions.send") {
      expect(request.params).not.toHaveProperty("timeoutMs");

      expect(request.params).toMatchObject({
        input: { type: "text", text: "Enter" },
        ifInput: { inputSeq: 2 },
      });
    }

    if (entry.method === "sessions.wait") {
      expect(request.params.after.seq).toBe(2);
      expect(request.params.quietMs).toBe(300);
    }

    const rejected = await cli(root, ["terminal", ...entry.args(epoch + "x"), "--json"]);

    expect(rejected.code, rejected.stdout + rejected.stderr).toBe(2);
    expect(JSON.parse(rejected.stdout)).toMatchObject({ error: { code: "invalid_argument" } });
    expect(server.requests).toHaveLength(count + 1);
  }

  const resized = await cli(root, [
    "terminal",
    "resize",
    "--cols",
    "00080",
    "--rows",
    "00024",
    "--timeout-ms",
    "0001",
    "--json",
  ]);

  expect(resized.code, resized.stdout + resized.stderr).toBe(0);

  expect(JSON.parse(server.requests.at(-1)!.body)).toMatchObject({
    method: "sessions.resize",
    params: { cols: 80, rows: 24, timeoutMs: 1 },
  });

  const count = server.requests.length;

  for (const args of [
    ["wait", "--after", "epoch"],
    ["snapshot", "--tail", "1e2"],
    ["send", "--text", "x", "--if-input", "epoch:+1"],
    ["wait", "--after", "with:colon:1"],
  ]) {
    const reply = await cli(root, ["terminal", ...args, "--json"]);

    expect(reply.code, reply.stdout + reply.stderr).toBe(2);
    expect(JSON.parse(reply.stdout)).toMatchObject({ error: { code: "invalid_argument" } });
  }

  const dimensions = await cli(root, [
    "terminal",
    "resize",
    "--cols",
    "501",
    "--rows",
    "24",
    "--json",
  ]);

  expect(dimensions.code).toBe(2);
  expect(JSON.parse(dimensions.stdout).error.message).toMatch(/--cols:.*1 to 500/);
  expect(server.requests).toHaveLength(count);

  rejectRemote = true;
  const remote = await cli(root, ["terminal", "snapshot", "--json"]);

  expect(remote.code).toBe(1);

  expect(JSON.parse(remote.stdout)).toMatchObject({
    outcome: "failed",
    error: { code: "invalid_argument", message: "Rejected by device" },
  });

  expect(server.requests).toHaveLength(count + 1);
});

test("activity waits map positions, quiet intervals and session overrides", async () => {
  const root = await directory();

  await writeFile(
    join(root, ".kiteline.json"),
    JSON.stringify({ device: "d", workspace: "w", session: "saved-session" }),
  );

  const result = {
    reason: "quiet",
    snapshot: {
      position: { epoch: "e", seq: 1 },
      input: { epoch: "e", inputSeq: 0 },
      cols: 80,
      rows: 24,
      active: "normal",
      cursor: { x: 0, y: 0, visible: true },
      synchronizedOutput: false,
      programStatus: [],
      screen: [],
    },
  };

  const server = await fixture((_request, response) =>
    json(response, { outcome: "succeeded", result }),
  );

  await save(root, server.url);
  for (const args of [
    ["--after", "e:0"],
    [
      "--session",
      "chosen-session",
      "--after",
      "e:0",
      "--quiet-ms",
      "0012",
      "--timeout-ms",
      "0034",
      "--tail",
      "0005",
      "--attrs",
    ],
  ]) {
    const reply = await cli(root, ["terminal", "wait", ...args, "--json"]);

    expect(reply.code, reply.stdout + reply.stderr).toBe(0);
    expect(JSON.parse(reply.stdout)).toMatchObject({ outcome: "succeeded", result });
  }

  expect(
    server.requests.map((request) => {
      const { method, params } = JSON.parse(request.body);

      return { method, params };
    }),
  ).toEqual([
    {
      method: "sessions.wait",
      params: {
        workspaceId: "w",
        sessionId: "saved-session",
        mode: "attention",
        after: { epoch: "e", seq: 0 },
        quietMs: 300,
        timeoutMs: 10000,
      },
    },
    {
      method: "sessions.wait",
      params: {
        workspaceId: "w",
        sessionId: "chosen-session",
        mode: "attention",
        after: { epoch: "e", seq: 0 },
        quietMs: 12,
        timeoutMs: expect.any(Number),
        tail: 5,
        attrs: true,
      },
    },
  ]);
});

type HttpFixture = Awaited<ReturnType<typeof fixture>>;

type CliReply = Awaited<ReturnType<typeof cli>>;

const startupAllowanceMs: number = 3_000;
const cleanupAllowanceMs: number = 5_000;
const waitProcessAllowanceMs: number = startupAllowanceMs + waitReplyGraceMs.remote;
const shortWaitMs: number = 500;
const shortWaitProcessMs: number = shortWaitMs + waitProcessAllowanceMs;

test.each([
  { options: [], stalled: "sessions.wait" },
  { options: ["--after", "epoch:1", "--quiet-ms", "300"], stalled: "sessions.wait" },
  { options: ["--contains", "MATCH"], stalled: "sessions.snapshot" },
  { options: ["--contains", "MATCH"], stalled: "sessions.wait" },
])(
  "remote wait $options cancels an unanswered $stalled at the caller's deadline",
  async ({ options, stalled }: { options: string[]; stalled: string }): Promise<void> => {
    const root: string = await directory();
    let disconnected: boolean = false;

    const server: HttpFixture = await fixture(
      (request: Request, response: ServerResponse): void => {
        const { method }: { method: string } = JSON.parse(request.body);

        if (method === stalled) {
          response.once("close", (): void => {
            disconnected = !response.writableEnded;
          });

          return;
        }

        json(response, { outcome: "succeeded", result: { reason: "full", ...terminalScreen(1) } });
      },
    );

    await save(root, server.url);

    const args: string[] = [
      "terminal",
      "wait",
      "--device",
      "d",
      "--workspace",
      "w",
      "--session",
      "s",
      ...options,
      "--timeout-ms",
      String(shortWaitMs),
      "--json",
    ];

    const startedAt: number = performance.now();

    const reply: CliReply = await cli(root, args, {
      processTimeoutMs: stalled === "sessions.wait" ? shortWaitProcessMs : undefined,
    });

    expect(reply.signal).toBeNull();
    expect(reply.code, reply.stdout + reply.stderr).toBe(1);
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(shortWaitMs);

    expect(JSON.parse(reply.stdout)).toMatchObject({
      outcome: "failed",
      error: { code: "timeout" },
      verification: `${remoteLauncher} ${args.join(" ")}`,
    });

    await expect.poll(() => disconnected).toBe(true);
  },
  shortWaitProcessMs + cleanupAllowanceMs,
);

test("remote contains accepts a long total budget without overflowing its initial request", async () => {
  const timeoutMs = Number.MAX_SAFE_INTEGER;
  const root = await directory();

  const server = await fixture((_request, response) => {
    setTimeout(
      () =>
        json(response, {
          outcome: "succeeded",
          result: {
            reason: "full",
            ...terminalScreen(1, { screen: [{ text: "MATCH", wrapped: false }] }),
          },
        }),
      20,
    );
  });

  await save(root, server.url);

  const reply = await cli(root, [
    "terminal",
    "wait",
    "--device",
    "d",
    "--workspace",
    "w",
    "--session",
    "s",
    "--contains",
    "MATCH",
    "--timeout-ms",
    String(timeoutMs),
    "--json",
  ]);

  expect(reply.code, reply.stdout + reply.stderr).toBe(0);

  expect(JSON.parse(reply.stdout)).toMatchObject({
    outcome: "succeeded",
    result: { reason: "matched" },
  });

  expect(reply.stderr).toBe("");
});

const extraWaitMs: number = 2_000;
const remoteWaitMs: number = limits.interactionTimeout + extraWaitMs;
const remoteWaitProcessMs: number = remoteWaitMs + waitProcessAllowanceMs;

test(
  "remote waits outlive a single request and can recover an unanswered initial snapshot",
  async (): Promise<void> => {
    const root: string = await directory();
    let snapshots: number = 0;

    const server: HttpFixture = await fixture(
      (request: Request, response: ServerResponse): void => {
        const { method }: { method: string } = JSON.parse(request.body);

        if (method === "sessions.snapshot") {
          snapshots++;
          if (snapshots > 1) {
            json(response, {
              outcome: "succeeded",
              result: {
                reason: "full",
                ...terminalScreen(1, { screen: [{ text: "MATCH", wrapped: false }] }),
              },
            });
          }
        }
      },
    );

    await save(root, server.url);

    const args: string[] = [
      "terminal",
      "wait",
      "--device",
      "d",
      "--workspace",
      "w",
      "--session",
      "s",
      "--timeout-ms",
      String(remoteWaitMs),
      "--json",
    ];

    const startedAt: number = performance.now();
    const exiting: Promise<CliReply> = cli(root, args, { processTimeoutMs: remoteWaitProcessMs });

    const matching: Promise<CliReply> = cli(root, [...args, "--contains", "MATCH"], {
      processTimeoutMs: remoteWaitProcessMs,
    });

    const exitReply: CliReply = await exiting;

    expect(exitReply.code).toBe(1);
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(remoteWaitMs);

    expect(JSON.parse(exitReply.stdout)).toMatchObject({
      outcome: "failed",
      error: { code: "timeout" },
      verification: `${remoteLauncher} ${args.join(" ")}`,
    });

    const matchReply: CliReply = await matching;

    expect(matchReply.code, matchReply.stdout + matchReply.stderr).toBe(0);

    expect(JSON.parse(matchReply.stdout)).toMatchObject({
      outcome: "succeeded",
      result: { reason: "matched" },
    });
  },
  remoteWaitProcessMs + cleanupAllowanceMs,
);

test("a recorder timeout during a read reports a failed wait with the original detail", async (): Promise<void> => {
  const root: string = await directory();

  const error: { code: string; message: string } = {
    code: "timeout",
    message: "Recorder did not acknowledge the operation",
  };

  const server: HttpFixture = await fixture((_request: Request, response: ServerResponse): void => {
    json(response, { outcome: "unknown", error });
  });

  await save(root, server.url);
  const timeoutMs: number = 500;

  const args: string[] = [
    "terminal",
    "wait",
    "--device",
    "d",
    "--workspace",
    "w",
    "--session",
    "s",
    "--timeout-ms",
    String(timeoutMs),
    "--json",
  ];

  const reply: CliReply = await cli(root, args);

  expect(reply.code).toBe(1);

  expect(JSON.parse(reply.stdout)).toMatchObject({
    outcome: "failed",
    error,
    verification: `${remoteLauncher} ${args.join(" ")}`,
  });
});

test.each(["rejected", "disconnected"])(
  "contains preserves an initial remote snapshot failure when it is %s",
  async (failure) => {
    const root = await directory();

    const server = await fixture((_request, response) => {
      if (failure === "disconnected") {
        return response.destroy();
      }

      json(response, {
        outcome: "failed",
        error: { code: "permission_denied", message: "Screen access denied" },
      });
    });

    await save(root, server.url);

    const reply = await cli(root, [
      "terminal",
      "wait",
      "--device",
      "d",
      "--workspace",
      "w",
      "--session",
      "s",
      "--contains",
      "MATCH",
      "--timeout-ms",
      "1000",
      "--json",
    ]);

    expect(reply.code, reply.stdout + reply.stderr).toBe(1);
    const value = JSON.parse(reply.stdout);

    expect(value).toMatchObject({
      outcome: "failed",
      error: { code: failure === "disconnected" ? "io_error" : "permission_denied" },
    });

    expect(value.verification).toBe(
      `${remoteLauncher} terminal wait --device d --workspace w --session s --contains MATCH --timeout-ms 1000 --json`,
    );

    expect(server.requests).toHaveLength(1);
  },
);

test("terminal text preserves physical lines and keeps attrs outside the body", async () => {
  const root = await directory();

  await writeFile(
    join(root, ".kiteline.json"),
    JSON.stringify({ device: "d", workspace: "w", session: "s" }),
  );

  const value = {
    reason: "full",
    position: { epoch: "e", seq: 1 },
    input: { epoch: "e", inputSeq: 2 },
    cols: 20,
    rows: 4,
    active: "alternate",
    cursor: { x: 2, y: 2, visible: false },
    synchronizedOutput: false,
    programStatus: [],
    tail: {
      buffer: "normal",
      omitted: 7,
      lines: [
        { text: "old", wrapped: false, attrs: [] },
        { text: "", wrapped: false, attrs: [] },
      ],
    },
    screen: [
      { text: "  indented", wrapped: false, attrs: [] },
      { text: "", wrapped: false, attrs: [] },
      { text: "select", wrapped: true, attrs: [{ start: 0, end: 6, inverse: true }] },
      { text: "", wrapped: false, attrs: [] },
    ],
  };

  let responseValue: unknown = value;

  const server = await fixture((_request, response) =>
    json(response, { outcome: "succeeded", result: responseValue }),
  );

  await save(root, server.url);
  const human = await cli(root, ["terminal", "snapshot", "--tail", "4", "--attrs"]);

  expect(human.code, human.stderr).toBe(0);
  expect(human.stdout).toBe("old\n\n  indented\n\nselect\n");
  expect(human.stderr).toContain("screen=4 printed=3");
  expect(human.stderr).toContain("tail=2 printed=2 omitted=7");
  expect(human.stderr).toContain("screen.wrapped=[2]");
  expect(human.stderr).toContain("tail.attrs=[]");

  expect(human.stderr).toContain(
    'screen.attrs=[{"line":2,"attrs":[{"start":0,"end":6,"inverse":true}]}]',
  );

  expect(human.stderr).toContain('"inverse":true');
  const structured = await cli(root, ["terminal", "snapshot", "--tail", "4", "--attrs", "--json"]);

  expect(structured.stderr).toBe("");
  expect(JSON.parse(structured.stdout)).toEqual({ outcome: "succeeded", result: value });
  responseValue = { ...value, tail: undefined, screen: [{ text: "\u00a0", wrapped: false }] };
  const whitespace = await cli(root, ["terminal", "snapshot"]);

  expect(whitespace.stdout).toBe("\u00a0\n");
  expect(whitespace.stderr).not.toContain(".attrs=");
  expect(server.requests).toHaveLength(3);

  expect(server.requests.map((r) => JSON.parse(r.body).method)).toEqual(
    Array(3).fill("sessions.snapshot"),
  );
});

test("literal text has one send RPC and unknown input is never retried", async () => {
  const root = await directory();

  await writeFile(
    join(root, ".kiteline.json"),
    JSON.stringify({ device: "d", workspace: "w", session: "s" }),
  );

  const server = await fixture((_request, response) => response.destroy());

  await save(root, server.url);

  const reply = await cli(root, [
    "terminal",
    "send",
    "--session",
    "s",
    "--text",
    "Enter",
    "--enter",
    "--if-input",
    "e:2",
    "--json",
  ]);

  expect(reply.code).toBe(3);

  expect(JSON.parse(reply.stdout)).toMatchObject({
    outcome: "unknown",
    error: { code: "io_error", message: "No operation result was received" },
    verification: `${remoteLauncher} terminal snapshot --device d --workspace w --session s --json`,
  });

  expect(server.requests).toHaveLength(1);

  expect(JSON.parse(server.requests[0]!.body)).toMatchObject({
    method: "sessions.send",
    params: {
      workspaceId: "w",
      sessionId: "s",
      input: { type: "text", text: "Enter", enter: true },
      ifInput: { epoch: "e", inputSeq: 2 },
    },
  });
});

const remoteDefaultWaitVerification: string = `${remoteLauncher} terminal wait --device d --workspace w --session created --timeout-ms 60000 --json`;

test.each([
  {
    error: { code: "timeout", message: "Create confirmation lost" },
    options: ["--wait"],
    sessionVerification: remoteDefaultWaitVerification,
  },
  {
    error: {
      code: "unsupported",
      message: "tmux configuration failed; terminal cleanup failed: Permission denied",
    },
    options: ["--wait"],
    sessionVerification: remoteDefaultWaitVerification,
    verificationNote: "The program may have run. Check the results before trying again.",
  },
  {
    error: { code: "recording_unavailable", message: "Terminal recorder exited" },
    options: ["--wait", "--timeout-ms", "30000", "--tail", "40", "--attrs"],
    sessionVerification: `${remoteLauncher} terminal wait --device d --workspace w --session created --timeout-ms 30000 --tail 40 --attrs --json`,
  },
  {
    error: { code: "io_error", message: "Create confirmation lost" },
    options: [],
    sessionVerification: `${remoteLauncher} terminal snapshot --device d --workspace w --session created --json`,
  },
] as const)(
  "unconfirmed remote terminal creation with $error.code verifies the returned session and ignores the saved one",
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
    const root: string = await directory();

    await writeFile(
      join(root, ".kiteline.json"),
      JSON.stringify({ device: "d", workspace: "w", session: "old" }),
    );

    const result: { sessionId: string } = { sessionId: "created" };

    const server: Awaited<ReturnType<typeof fixture>> = await fixture(
      (_request: Request, response: ServerResponse): void => {
        json(response, { outcome: "unknown", error, result });
      },
    );

    await save(root, server.url);
    const args: string[] = ["terminal", "create", ...options];
    const list: string = `${remoteLauncher} terminal list --device d --workspace w --json`;
    const structured: Awaited<ReturnType<typeof cli>> = await cli(root, [...args, "--json"]);

    expect(structured).toMatchObject({ code: 3, stderr: "" });

    expect(JSON.parse(structured.stdout)).toEqual({
      outcome: "unknown",
      error,
      result,
      verification: list,
      sessionVerification,
      ...(verificationNote ? { verificationNote } : {}),
    });

    const text: Awaited<ReturnType<typeof cli>> = await cli(root, args);

    const lines: string[] = [
      `unknown [${error.code}] ${error.message}`,
      `result=${JSON.stringify(result)}`,
      `Verification command: ${list}`,
      `Session verification command: ${sessionVerification}`,
    ];

    if (verificationNote) {
      lines.push(verificationNote);
    }

    expect(text).toMatchObject({ code: 3, stdout: "", stderr: lines.join("\n") + "\n" });
  },
);

test.each([
  { code: "unsupported", message: "Unsupported operation" },
  { code: "recording_unavailable", message: "Terminal recorder exited" },
] as const)(
  "a failed creation with $code does not point to a saved session",
  async (error: KitelineError): Promise<void> => {
    const root: string = await directory();

    await writeFile(
      join(root, ".kiteline.json"),
      JSON.stringify({ device: "d", workspace: "w", session: "old" }),
    );

    const server: Awaited<ReturnType<typeof fixture>> = await fixture(
      (_request: Request, response: ServerResponse): void => {
        json(response, { outcome: "failed", error });
      },
    );

    await save(root, server.url);

    const reply: Awaited<ReturnType<typeof cli>> = await cli(root, [
      "terminal",
      "create",
      "--json",
    ]);

    expect(reply).toMatchObject({ code: 1, stderr: "" });
    expect(JSON.parse(reply.stdout)).toEqual({ outcome: "failed", error });
  },
);

test("a lost create reply verifies only the workspace even with a saved session", async (): Promise<void> => {
  const root: string = await directory();

  await writeFile(
    join(root, ".kiteline.json"),
    JSON.stringify({ device: "d", workspace: "w", session: "old" }),
  );

  const server: Awaited<ReturnType<typeof fixture>> = await fixture(
    (_request: Request, response: ServerResponse): void => {
      response.destroy();
    },
  );

  await save(root, server.url);
  const reply: Awaited<ReturnType<typeof cli>> = await cli(root, ["terminal", "create", "--json"]);

  expect(reply).toMatchObject({ code: 3, stderr: "" });

  expect(JSON.parse(reply.stdout)).toEqual({
    outcome: "unknown",
    error: { code: "io_error", message: "No operation result was received" },
    verification: `${remoteLauncher} terminal list --device d --workspace w --json`,
  });
});

test.each(["server connection lost", "device offline"])(
  "confirmed remote creation stays partial when observing fails with %s",
  async (failure) => {
    const root = await directory();

    const session = {
      id: "created",
      workspaceId: "w",
      name: "Build",
      createdAt: "2026-12-10T00:00:00.000Z",
      historyLines: 1000,
      state: "running",
      webStatus: "available",
    };

    const server = await fixture((request, response) => {
      const { method } = JSON.parse(request.body);

      if (method === "sessions.create") {
        return json(response, { outcome: "succeeded", result: session });
      }

      if (failure === "server connection lost") {
        return response.destroy();
      }

      json(response, {
        outcome: "unknown",
        error: { code: "offline", message: "Device connection lost; operation outcome is unknown" },
      });
    });

    await save(root, server.url);

    const reply = await cli(root, [
      "terminal",
      "create",
      "--device",
      "d",
      "--workspace",
      "w",
      "--command",
      "exit 7",
      "--wait",
      "--timeout-ms",
      "1000",
      "--tail",
      "40",
      "--attrs",
      "--json",
    ]);

    expect(reply.code, reply.stdout + reply.stderr).toBe(1);

    expect(JSON.parse(reply.stdout)).toMatchObject({
      outcome: "partial",
      error: { code: failure === "server connection lost" ? "io_error" : "offline" },
      result: { sessionId: "created", session },
      verification: `${remoteLauncher} terminal wait --device d --workspace w --session created --timeout-ms 1000 --tail 40 --attrs --json`,
    });

    expect(reply.stderr).toBe("sessionId=created\n");

    expect(server.requests.map((request) => JSON.parse(request.body).method)).toEqual([
      "sessions.create",
      "sessions.wait",
    ]);
  },
);

test.each(["snapshot", "wait", "send", "end"])(
  "remote %s keeps read and write outcomes distinct after the device disconnects",
  async (command) => {
    const root = await directory();

    const server = await fixture((_request, response) =>
      json(response, {
        outcome: "unknown",
        error: { code: "offline", message: "Device connection lost; operation outcome is unknown" },
      }),
    );

    await save(root, server.url);

    const args = [
      "terminal",
      command,
      "--device",
      "d",
      "--workspace",
      "w",
      "--session",
      "s",
      "--json",
    ];

    if (command === "send") {
      args.push("--text", "x");
    }

    const reply = await cli(root, args);
    const writes = command === "send" || command === "end";

    expect(reply.code, reply.stdout + reply.stderr).toBe(writes ? 3 : 1);

    expect(JSON.parse(reply.stdout)).toMatchObject({
      outcome: writes ? "unknown" : "failed",
      error: { code: "offline" },
      verification: expect.stringContaining(`${remoteLauncher} terminal`),
    });

    expect(server.requests).toHaveLength(1);
  },
);

test("terminal Web URL checks the selected workspace instead of guessing another session", async () => {
  const root = await directory();

  await writeFile(
    join(root, ".kiteline.json"),
    JSON.stringify({ device: "d", workspace: "w", session: "s" }),
  );

  const server = await fixture((_request, response) =>
    json(response, {
      outcome: "succeeded",
      result: { sessions: [{ id: "s", workspaceId: "w" }], ended: [] },
    }),
  );

  await save(root, server.url);
  const url = await cli(root, ["web", "url"]);

  expect(url.code, url.stderr).toBe(0);
  expect(url.stdout).toBe(`${server.url}/devices/d/workspaces/w/terminal?session=s\n`);
  const wrong = await cli(root, ["web", "url", "--workspace", "other", "--json"]);

  expect(wrong.code).toBe(1);
  expect(JSON.parse(wrong.stdout)).toMatchObject({ error: { code: "not_found" } });
  expect(server.requests).toHaveLength(2);
});

test.each([0, 1, 2, 3])(
  "a closed stdout pipe preserves command result exit code %s",
  async (code) => {
    const root = await directory();

    const server = await fixture((_request, response) => {
      if (code === 1) {
        json(response, { error: { code: "io_error", message: "Remote failure" } }, 500);
      } else if (code === 3) {
        json(response, {
          outcome: "unknown",
          error: { code: "io_error", message: "Result unconfirmed" },
        });
      } else {
        json(response, { devices });
      }
    });

    let args: string[];

    if (code === 2) {
      args = ["--bogus", "--json"];
    } else if (code === 3) {
      args = [
        "terminal",
        "send",
        "--device",
        "d",
        "--workspace",
        "w",
        "--session",
        "s",
        "--text",
        "x",
        "--json",
      ];
    } else {
      args = ["targets", "--json"];
    }

    const reply = await cli(root, args, {
      closedOutput: true,
      env: { KITELINE_URL: server.url, KITELINE_TOKEN: "token" },
    });

    expect(reply).toMatchObject({ code, signal: null, stdout: "", stderr: "" });
  },
);

test.each([2, 3])("a closed stderr pipe preserves text-mode exit code %s", async (code) => {
  const root = await directory();

  const server = await fixture((_request, response) =>
    json(response, {
      outcome: "unknown",
      error: { code: "io_error", message: "Result unconfirmed" },
    }),
  );

  const args =
    code === 2
      ? ["--bogus"]
      : ["terminal", "send", "--device", "d", "--workspace", "w", "--session", "s", "--text", "x"];

  const reply = await cli(root, args, {
    closedStderr: true,
    env: { KITELINE_URL: server.url, KITELINE_TOKEN: "token" },
  });

  expect(reply).toMatchObject({ code, signal: null, stdout: "", stderr: "" });
});

test("a timed-out multi-session read continues from both original positions", async () => {
  const root = await directory();

  await writeFile(
    join(root, ".kiteline.json"),
    JSON.stringify({ device: "d", workspace: "w", session: "other" }),
  );

  const result = { reason: "timeout", snapshot: terminalScreen(72) };

  const server = await fixture((_request, response) =>
    json(response, { outcome: "succeeded", result }),
  );

  await save(root, server.url);
  const positions = "slow=a:1,fast=b:2";

  const reply = await cli(root, [
    "terminal",
    "wait",
    "--any",
    positions,
    "--timeout-ms",
    "1",
    "--json",
  ]);

  expect(reply.code, reply.stderr).toBe(0);

  expect(JSON.parse(reply.stdout)).toMatchObject({
    outcome: "succeeded",
    result: { ...result, sessionId: expect.stringMatching(/^(slow|fast)$/) },
    verification: `${remoteLauncher} terminal wait --device d --workspace w --any '${positions}' --quiet-ms 300 --timeout-ms 1 --json`,
  });
});

test("remote wait cancels the other HTTP read when a session exits first", async () => {
  const root = await directory();

  await writeFile(
    join(root, ".kiteline.json"),
    JSON.stringify({ device: "d", workspace: "w", session: "ignored" }),
  );

  let cancelled = false;
  let finish: ServerResponse | undefined;
  let slow: ServerResponse | undefined;
  const ended = { reason: "ended", exitCode: null, explicit: false };

  const server = await fixture((request, response) => {
    const { params } = JSON.parse(request.body);

    if (params.sessionId === "fast") {
      finish = response;
    } else {
      slow = response;

      response.once("close", () => {
        cancelled = !response.writableEnded;
      });
    }

    if (finish && slow) {
      json(finish, { outcome: "succeeded", result: ended });
    }
  });

  await save(root, server.url);
  const reply = await cli(root, ["terminal", "wait", "--any", "slow=a:1,fast=b:2", "--json"]);

  expect(reply.code, reply.stderr).toBe(0);

  expect(JSON.parse(reply.stdout)).toEqual({
    outcome: "succeeded",
    result: { ...ended, sessionId: "fast" },
  });

  await expect.poll(() => cancelled).toBe(true);

  expect(server.requests.map((request) => JSON.parse(request.body).params)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        workspaceId: "w",
        sessionId: "fast",
        after: { epoch: "b", seq: 2 },
      }),
      expect.objectContaining({
        workspaceId: "w",
        sessionId: "slow",
        after: { epoch: "a", seq: 1 },
      }),
    ]),
  );
});

test("remote shared management lists metadata and sends an explicitly targeted end", async () => {
  const root = await directory();

  await writeFile(
    join(root, ".kiteline.json"),
    JSON.stringify({
      device: "device-full-id",
      workspace: "workspace-full-id",
      session: "saved-session",
    }),
  );

  const server = await fixture((request, response) =>
    json(
      response,
      request.path === "/api/devices"
        ? { devices }
        : { outcome: "succeeded", result: { ended: true } },
    ),
  );

  await save(root, server.url);
  expect((await cli(root, ["workspace", "list", "--json"])).code).toBe(0);
  expect((await cli(root, ["shortcuts", "list", "--json"])).code).toBe(0);
  const rejected = await cli(root, ["terminal", "end", "--json"]);

  expect(rejected.code).toBe(2);
  expect(server.requests).toHaveLength(2);
  const ended = await cli(root, ["terminal", "end", "--session", "chosen", "--json"]);

  expect(ended.code).toBe(0);

  expect(JSON.parse(server.requests.at(-1)!.body)).toMatchObject({
    method: "sessions.end",
    params: { workspaceId: "workspace-full-id", sessionId: "chosen" },
  });
});

test("remote create wait preserves its command and reports ended without conflating snapshot diagnostics", async () => {
  const root = await directory();

  await writeFile(join(root, ".kiteline.json"), JSON.stringify({ device: "d", workspace: "w" }));

  const ended = {
    reason: "ended",
    exitCode: 7,
    explicit: false,
    snapshotError: { code: "io_error", message: "Final snapshot unavailable" },
  };

  const command = "printf '中文 $variable'\nexit 7";

  const server = await fixture((request, response) => {
    const { method } = JSON.parse(request.body);

    json(response, {
      outcome: "succeeded",
      result:
        method === "sessions.create"
          ? {
              id: "created",
              workspaceId: "w",
              name: "Check",
              state: "running",
              webStatus: "available",
            }
          : ended,
    });
  });

  await save(root, server.url);
  const reply = await cli(root, ["terminal", "create", "--command", command, "--wait", "--json"]);

  expect(reply.code, reply.stdout + reply.stderr).toBe(0);

  expect(JSON.parse(reply.stdout)).toMatchObject({
    outcome: "succeeded",
    result: { sessionId: "created", ...ended },
  });

  expect(JSON.parse(server.requests[0]!.body)).toMatchObject({
    method: "sessions.create",
    params: { command },
  });

  expect(server.requests.map((request) => JSON.parse(request.body).method)).toEqual([
    "sessions.create",
    "sessions.wait",
  ]);
});

test.each(
  (["create", "wait"] as const).flatMap((command) =>
    (["initial", "wait"] as const).flatMap((source) =>
      [false, true].map((attrs) => ({ command, source, attrs })),
    ),
  ),
)(
  "remote $command preserves $source confirmed exit when attrs=$attrs and later reads disconnect",
  async ({ command, source, attrs }) => {
    for (const structured of [true, false]) {
      const root = await directory();

      const ended = {
        reason: "ended",
        exitCode: 7,
        explicit: false,
        snapshot: terminalScreen(2, { screen: [{ text: "CONFIRMED", wrapped: false }] }),
      };

      let delivered = false;
      let firstSegment = true;

      const server = await fixture((request, response) => {
        const { method } = JSON.parse(request.body);

        if (delivered) {
          return response.destroy();
        }

        if (method === "sessions.create") {
          return json(response, {
            outcome: "succeeded",
            result: {
              id: "created",
              workspaceId: "w",
              state: "running",
              webStatus: "available",
            },
          });
        }

        if (source === "wait" && firstSegment) {
          firstSegment = false;

          return json(response, {
            outcome: "succeeded",
            result: {
              reason: "timeout",
              snapshot: terminalScreen(1),
            },
          });
        }

        delivered = true;
        json(response, { outcome: "succeeded", result: ended });
      });

      await save(root, server.url);

      const reply = await cli(root, [
        "terminal",
        command,
        "--device",
        "d",
        "--workspace",
        "w",
        ...(command === "create" ? ["--command", "exit 7", "--wait"] : ["--session", "s"]),
        "--tail",
        "40",
        ...(attrs ? ["--attrs"] : []),
        ...(structured ? ["--json"] : []),
      ]);

      expect(reply.code, reply.stderr + reply.stdout).toBe(0);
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
