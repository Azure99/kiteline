import { tmpdir } from "node:os";
import { afterEach, expect, test } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createServer, type AddressInfo } from "node:net";
import { appVersion } from "@kiteline/shared/protocol";
import { Store } from "../src/store.js";

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function directory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "kiteline-server-cli-"));

  cleanups.push(() => rm(root, { recursive: true, force: true }));

  return root;
}

function cli(
  root: string,
  args: string[],
  { input = "", address = "127.0.0.1:0" }: { input?: string; address?: string } = {},
) {
  const child = spawn(process.execPath, [resolve("packages/server/dist/main.js"), ...args], {
    env: { ...process.env, KITELINE_DATA_DIR: root, KITELINE_LISTEN_ADDR: address },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";

  child.stdout.on("data", (data) => {
    stdout += data.toString();
  });

  child.stderr.on("data", (data) => {
    stderr += data.toString();
  });

  child.stdin.end(input);
  const closed = once(child, "close");

  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
    }

    await closed;
  });

  return { child, closed, stdout: () => stdout, stderr: () => stderr };
}

test("server CLI preserves a listen failure and releases state for the next start", async () => {
  const root = await directory();
  const holder = createServer();

  await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));

  const closeHolder = () =>
    new Promise<void>((resolve, reject) => {
      if (!holder.listening) {
        return resolve();
      }

      holder.close((error) => (error ? reject(error) : resolve()));
    });

  cleanups.push(closeHolder);
  const address = `127.0.0.1:${(holder.address() as AddressInfo).port}`;
  const failed = cli(root, [], { address });

  expect((await failed.closed)[0]).toBe(1);
  expect(failed.stderr()).toContain("EADDRINUSE");
  expect(failed.stderr()).toContain(address);

  await closeHolder();
  const serving = cli(root, [], { address });

  await expect.poll(serving.stdout).toContain(`Kiteline listening on http://${address}`);
  // Windows terminates the process without invoking POSIX signal handlers.
  serving.child.kill();
  await serving.closed;
});

test("server blocks maintenance until it exits, even when killed abruptly", async () => {
  const root = await directory();
  const serving = cli(root, []);

  await expect.poll(serving.stdout).toContain("Kiteline listening");

  for (const command of ["setup-token", "reset-password", "serve"]) {
    const blocked = cli(root, [command]);

    await blocked.closed;
    expect(blocked.child.exitCode).toBe(1);
    expect(blocked.stderr()).toContain("database is locked");
    expect(blocked.stdout()).toBe("");
  }

  serving.child.kill("SIGKILL");
  await serving.closed;

  const recovery = cli(root, ["setup-token"]);

  await recovery.closed;
  expect(recovery.child.exitCode).toBe(0);
});

test("server CLI validates arguments before accessing state and prints its version independently", async () => {
  const root = await directory();
  const data = join(root, "unused");

  for (const args of [
    ["--unknown"],
    ["setup-token", "extra"],
    ["--data-dir"],
    ["--data-dir", ""],
    ["--version", "serve"],
    ["--help", "serve"],
    ["--help", "--data-dir", data],
    ["--help", "--version"],
    ["other"],
  ]) {
    const result = cli(data, args);

    expect((await result.closed)[0]).toBe(1);
    expect(result.stderr()).toBeTruthy();
    expect(await readdir(root)).toEqual([]);
  }

  const result = cli(data, ["--version"]);

  expect((await result.closed)[0]).toBe(0);
  expect(result.stdout().trim()).toBe(appVersion);
  expect(await readdir(root)).toEqual([]);
});

test("server help skips configuration and a malformed listen address stays private", async () => {
  const root = await directory();
  const data = join(root, "unused");
  const address = "private-host:invalid-port";
  const help = cli(data, ["--help"], { address });

  await help.closed;
  expect(help.child.exitCode).toBe(0);
  expect(help.stdout()).toContain("Usage: kiteline-server");
  expect(help.stdout()).toContain("--data-dir DIR");
  expect(help.stderr()).toBe("");
  expect(await readdir(root)).toEqual([]);

  const serve = cli(data, ["serve"], { address });

  await serve.closed;
  expect(serve.child.exitCode).toBe(1);
  expect(serve.stderr()).toContain("KITELINE_LISTEN_ADDR");
  expect(serve.stderr()).toContain("HOST:PORT");
  expect(serve.stderr()).not.toContain("private-host");
  expect(await readdir(root)).toEqual([]);
});

test("server recovery uses the selected state and retains devices through password replacement", async () => {
  const root = await directory();
  const data = join(root, "selected");
  const setup = cli(join(root, "unused"), ["--data-dir", data, "setup-token"]);

  expect((await setup.closed)[0]).toBe(0);
  expect(await readdir(root)).toEqual(["selected"]);
  const store = new Store(data);
  let identity;

  try {
    await store.setup(setup.stdout().trim(), "initial-password");
    identity = store.bind(store.newBinding().code, "Existing device");
    store.createLogin(60_000);
  } finally {
    store.close();
  }

  if (process.platform !== "win32") {
    await chmod(data, 0o755);
  }

  const reset = cli(data, ["reset-password"], { input: " replacement password \n" });

  expect((await reset.closed)[0]).toBe(0);
  expect(reset.stdout()).toContain("Password updated");
  expect(reset.stdout()).not.toContain("replacement password");
  if (process.platform !== "win32") {
    expect((await stat(data)).mode & 0o777).toBe(0o700);
  }

  const restored = new Store(data);

  try {
    expect(await restored.verifyPassword(" replacement password ")).toBe(true);

    expect(restored.db.prepare("SELECT count(*) AS count FROM sessions").get()).toEqual({
      count: 0,
    });

    expect(restored.authenticateAgent(identity.deviceToken)?.id).toBe(identity.deviceId);
  } finally {
    restored.close();
  }

  const empty = cli(data, ["reset-password"]);

  expect((await empty.closed)[0]).toBe(1);
  expect(empty.stdout()).not.toContain("Password updated");
  const serving = cli(data, []);

  await expect.poll(serving.stdout).toContain("Kiteline listening");
  serving.child.kill();
  await serving.closed;
});

// POSIX mode bits and graceful SIGTERM delivery do not describe Windows ACLs or termination.
test.skipIf(process.platform === "win32")(
  "server restricts state permissions and gracefully releases its lock on SIGTERM",
  async () => {
    const root = await directory();

    await chmod(root, 0o755);
    const serving = cli(root, []);

    await expect.poll(serving.stdout).toContain("Kiteline listening");
    expect((await stat(root)).mode & 0o777).toBe(0o700);
    serving.child.kill("SIGTERM");
    expect((await serving.closed)[0]).toBe(0);
    const recovery = cli(root, ["setup-token"]);

    await recovery.closed;
    expect(recovery.child.exitCode).toBe(0);
  },
);
