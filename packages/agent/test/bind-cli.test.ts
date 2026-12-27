import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, test } from "vitest";
import { record, string } from "@kiteline/shared/protocol";
import { serverFixture } from "../../server/test/fixture.js";

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

type BindingMode =
  | "success"
  | "disconnect"
  | "invalid-record"
  | "invalid-identity"
  | "invalid-rejection"
  | "invalid-json"
  | "save-failure"
  | "reject";

async function bindingFixture(
  mode: BindingMode,
  { proxyUrl }: { proxyUrl?: string } = {},
): Promise<{
  server: Awaited<ReturnType<typeof serverFixture>>;
  dataDir: string;
  origin: string;
  readonly posted: number;
  readonly identity: { deviceId: string; deviceToken: string } | undefined;
  readonly fixtureError: unknown;
  run(code?: string): Promise<{
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }>;
}> {
  const server = await serverFixture();

  cleanups.push(server.close);
  const root = await mkdtemp(join(tmpdir(), "kiteline-bind-cli-"));

  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");

  const env = {
    ...process.env,
    HOME: join(root, "home"),
    CODEX_HOME: join(root, "codex"),
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_DATA_HOME: join(root, "xdg-data"),
    XDG_CACHE_HOME: join(root, "xdg-cache"),
    XDG_STATE_HOME: join(root, "xdg-state"),
    XDG_RUNTIME_DIR: join(root, "xdg-run"),
    TMPDIR: join(root, "tmp"),
    TMP: join(root, "tmp"),
    TEMP: join(root, "tmp"),
    KITELINE_AGENT_HOME: dataDir,
    KITELINE_AGENT_RUN_DIR: join(root, "run"),
    HTTP_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    NO_PROXY: proxyUrl ? "" : "127.0.0.1",
    no_proxy: proxyUrl ? "" : "127.0.0.1",
  };

  for (const path of [env.HOME, env.TMPDIR]) {
    await mkdir(path);
  }

  const binding = server.store.newBinding();
  let posted = 0;
  let identity: { deviceId: string; deviceToken: string } | undefined;
  let fixtureError: unknown;

  const proxy = createServer((request, response) => {
    void (async () => {
      let body = "";

      for await (const chunk of request) {
        body += chunk.toString();
      }

      posted++;

      const upstream = await fetch(server.origin + request.url, {
        method: request.method,
        headers: { "content-type": "application/json" },
        body,
      });

      const result: unknown = await upstream.json();

      if (upstream.ok) {
        const value = record(result);

        identity = { deviceId: string(value.deviceId), deviceToken: string(value.deviceToken) };
        if (mode === "save-failure") {
          await mkdir(join(dataDir, "connection.json"));
        }
      }

      if (mode === "disconnect") {
        return response.destroy();
      }

      response.setHeader("content-type", "application/json");
      if (mode === "invalid-record") {
        return response.end(JSON.stringify("invalid record"));
      }

      if (mode === "invalid-identity") {
        return response.end(JSON.stringify({ deviceId: identity?.deviceId }));
      }

      if (mode === "invalid-rejection") {
        response.statusCode = 502;

        return response.end(JSON.stringify({ error: null }));
      }

      if (mode === "invalid-json") {
        return response.end(`{"deviceToken":"${identity?.deviceToken}" invalid JSON`);
      }

      response.statusCode = upstream.status;
      response.end(JSON.stringify(result));
    })().catch((error: unknown) => {
      fixtureError = error;
      response.destroy();
    });
  });

  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));

  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) => {
        proxy.closeAllConnections();
        proxy.close((error) => (error ? reject(error) : resolve()));
      }),
  );

  const origin = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

  return {
    server,
    dataDir,
    origin,
    get posted() {
      return posted;
    },
    get identity() {
      return identity;
    },
    get fixtureError() {
      return fixtureError;
    },
    async run(code = mode === "reject" ? `invalid-${binding.code}` : binding.code) {
      const child = spawn(
        process.execPath,
        [resolve("packages/agent/dist/main.js"), "bind", "--server", origin],
        { env, stdio: ["pipe", "pipe", "pipe"], timeout: 5000, killSignal: "SIGKILL" },
      );

      const closed = once(child, "close");

      let stdout = "";
      let stderr = "";

      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });

      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });

      child.stdin.end(code);
      const [exitCode, signal] = await closed;

      return { exitCode, signal, stdout, stderr };
    },
  };
}

test("binding disconnect after actual registration reports unknown and exit 3", async () => {
  const fixture = await bindingFixture("disconnect");
  const reply = await fixture.run();

  expect(fixture.fixtureError).toBeUndefined();
  expect(fixture.posted).toBe(1);
  expect(fixture.server.store.devices()).toHaveLength(1);
  expect(reply).toMatchObject({ exitCode: 3, signal: null, stdout: "" });
  expect(reply.stderr).toMatch(/^unknown \[io_error\] Binding result is unknown\./);
  expect(reply.stderr).toContain("check this binding");
  expect(reply.stderr).toContain("connection");
  expect(reply.stderr).not.toContain("deviceToken");
  expect(reply.stderr).not.toContain(fixture.identity!.deviceToken);

  await expect(readFile(join(fixture.dataDir, "connection.json"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test.each(["invalid-record", "invalid-identity", "invalid-rejection", "invalid-json"] as const)(
  "binding %s cannot turn an unusable registration receipt into a confirmed rejection",
  async (mode) => {
    const fixture = await bindingFixture(mode);
    const reply = await fixture.run();

    expect(fixture.fixtureError).toBeUndefined();
    expect(fixture.server.store.devices()).toHaveLength(1);
    expect(reply).toMatchObject({ exitCode: 3, signal: null, stdout: "" });
    expect(reply.stderr).toMatch(/^unknown \[io_error\] Binding result is unknown\./);
    expect(reply.stderr).toContain("invalid format");
    expect(reply.stderr).not.toContain("deviceToken");
    expect(reply.stderr).not.toContain(fixture.identity!.deviceToken);

    await expect(readFile(join(fixture.dataDir, "connection.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

test.each([
  { problem: "unsupported protocol", proxyUrl: "socks5://user:private-password@127.0.0.1" },
  { problem: "missing host", proxyUrl: "http://user:private-password@:8080" },
])(
  "a proxy with $problem keeps binding unconfirmed and hides credentials",
  async ({ proxyUrl }) => {
    const fixture = await bindingFixture("success", { proxyUrl });

    const reply = await fixture.run();

    expect(fixture.posted).toBe(0);
    expect(reply).toMatchObject({ exitCode: 3, signal: null, stdout: "" });
    expect(reply.stderr).toContain("check this binding");
    expect(reply.stderr).toContain("proxy URL");
    expect(reply.stderr).not.toContain("private-password");
  },
);

test("an explicit server binding rejection stays failed and creates no device", async () => {
  const fixture = await bindingFixture("reject");
  const reply = await fixture.run();

  expect(fixture.fixtureError).toBeUndefined();
  expect(fixture.posted).toBe(1);
  expect(fixture.server.store.devices()).toEqual([]);
  expect(reply).toMatchObject({ exitCode: 1, signal: null, stdout: "" });
  expect(reply.stderr).toMatch(/^failed \[forbidden\]/);
  expect(reply.stderr).not.toContain("Binding result is unknown");
});

test("confirmed binding with a failed credential save is partial and retains only its device ID", async () => {
  const fixture = await bindingFixture("save-failure");
  const reply = await fixture.run();

  expect(fixture.fixtureError).toBeUndefined();
  expect(fixture.posted, JSON.stringify(reply)).toBe(1);
  expect(fixture.server.store.devices()).toHaveLength(1);
  expect(reply).toMatchObject({ exitCode: 1, signal: null, stdout: "" });
  expect(reply.stderr).toMatch(/^partial \[/);
  expect(reply.stderr).toContain(`Device ${fixture.identity!.deviceId} was registered`);
  const result = reply.stderr.split("\n").find((line) => line.startsWith("result="));

  expect(JSON.parse(result!.slice("result=".length))).toEqual({
    deviceId: fixture.identity!.deviceId,
  });

  expect(reply.stderr).not.toContain(fixture.identity!.deviceToken);
  expect((await stat(join(fixture.dataDir, "connection.json"))).isDirectory()).toBe(true);
});

test("successful binding keeps the established output and persists the received credentials", async () => {
  const fixture = await bindingFixture("success");
  const reply = await fixture.run();

  expect(fixture.fixtureError).toBeUndefined();

  expect(reply).toEqual({
    exitCode: 0,
    signal: null,
    stdout: `Device bound: ${fixture.identity!.deviceId}\n`,
    stderr: "",
  });

  expect(JSON.parse(await readFile(join(fixture.dataDir, "connection.json"), "utf8"))).toEqual({
    ...fixture.identity,
    server: fixture.origin,
  });
});

test("oversized binding input remains a local usage error before posting", async () => {
  const fixture = await bindingFixture("success");
  const reply = await fixture.run("x".repeat(4097));

  expect(reply).toMatchObject({ exitCode: 2, signal: null, stdout: "" });
  expect(reply.stderr).toBe("failed [invalid_argument] Input is too long\n");
  expect(fixture.posted).toBe(0);
  expect(fixture.server.store.devices()).toEqual([]);
});
