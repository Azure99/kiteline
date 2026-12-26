import { once } from "node:events";
import { request } from "node:http";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { onTestFinished, expect, test } from "vitest";
import { OperationError } from "@kiteline/shared/protocol";
import { ApiError } from "@kiteline/shared/protocol/client";
import { testConfig } from "./support/config.js";
import { LocalServer, localRequest } from "../src/local.js";
import {
  terminalDirectory,
  removeTerminalDirectory,
} from "../../terminal-recorder/test/support/terminal.js";

test.skipIf(process.platform === "win32")(
  "local commands with missing or mismatched versions fail before dispatch",
  async () => {
    const root = await terminalDirectory();
    const config = testConfig(root, { runDir: root });
    const calls: string[] = [];

    const local = new LocalServer(config, async (method) => {
      calls.push(method);

      return {};
    });

    onTestFinished(async () => {
      await local.close();
      await removeTerminalDirectory(root);
    });

    await local.start();

    async function send(path: string, method: string): Promise<unknown> {
      const client = request({ socketPath: join(root, "agent.sock"), method: "POST", path });
      const received = once(client, "response");

      client.end(JSON.stringify({ method, params: {} }));
      const [response] = await received;

      return json(response);
    }

    for (const path of ["/rpc", "/rpc?appVersion=older"]) {
      expect(await send(path, "sessions.end")).toMatchObject({
        outcome: "failed",
        error: { code: "version_mismatch" },
      });
    }

    expect(await send("/rpc?appVersion=older", "doctor")).toMatchObject({
      outcome: "failed",
      error: { code: "version_mismatch" },
    });

    expect(await send("/rpc", "doctor")).toMatchObject({
      outcome: "succeeded",
      result: {
        items: [{ status: "error", detail: expect.stringContaining("version_mismatch") }],
      },
    });

    expect(calls).toEqual([]);
  },
);

test("local HTTP returns results and closing preserves unknown writes until sockets close", async () => {
  const root = await terminalDirectory();
  const config = testConfig(root, { runDir: root, shell: "unused" });
  let accepted!: () => void;

  const writing = new Promise<void>((resolve) => {
    accepted = resolve;
  });

  let aborted = false;

  const local = new LocalServer(config, async (method, params, signal) => {
    if (method !== "workspaces.add") {
      return params;
    }

    accepted();

    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        aborted = true;
        reject(signal.reason);
      });
    });
  });

  onTestFinished(async () => {
    await local.close();
    await removeTerminalDirectory(root);
  }, 30000);

  const connectionError = await localRequest(config, "workspaces.add", {}).catch(
    (error: unknown) => error,
  );

  expect(connectionError).toBeInstanceOf(Error);
  expect(connectionError).toBeInstanceOf(ApiError);

  expect(connectionError).toMatchObject({
    code: "offline",
    category: "connection",
    message: "Local agent connection is unavailable. Start the agent.",
  });

  expect(connectionError).not.toBeInstanceOf(OperationError);
  expect(connectionError).toHaveProperty("outcome", undefined);
  await local.start();
  expect(await localRequest(config, "doctor", { value: "hello" })).toEqual({ value: "hello" });

  const result = expect(localRequest(config, "workspaces.add", {})).rejects.toMatchObject({
    code: "offline",
    category: "connection",
    message: "Local agent connection is unavailable. Start the agent.",
    outcome: "unknown",
  });

  await writing;
  const closing = local.close();

  expect(local.close()).toBe(closing);
  await closing;
  await result;
  expect(aborted).toBe(true);
});

test.each(["directories.list", "toString", "constructor"])(
  "a received local %s request keeps its transport error when the server closes",
  async (method) => {
    const root = await terminalDirectory();
    const config = testConfig(root, { runDir: root, shell: "unused" });
    let accepted!: () => void;

    const received = new Promise<void>((resolve) => {
      accepted = resolve;
    });

    const local = new LocalServer(config, async (receivedMethod, _params, signal) => {
      expect(receivedMethod).toBe(method);
      accepted();

      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });

    onTestFinished(async () => {
      await local.close();
      await removeTerminalDirectory(root);
    }, 30000);

    await local.start();
    const pending = localRequest(config, method, {}).catch((error: unknown) => error);

    await received;
    await local.close();
    const error = await pending;

    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ code: "offline", category: "connection" });
    expect(error).not.toBeInstanceOf(OperationError);
    expect(error).toHaveProperty("outcome", undefined);
  },
);

test("a caller signal releases one local observation and leaves the server usable", async () => {
  const root = await terminalDirectory();
  const config = testConfig(root, { runDir: root, shell: "unused" });
  const controller = new AbortController();
  let accepted!: () => void;

  const received = new Promise<void>((resolve) => {
    accepted = resolve;
  });

  let cancelled = false;

  const local = new LocalServer(config, async (method, params, signal) => {
    if (method !== "sessions.snapshot") {
      return params;
    }

    accepted();

    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener(
        "abort",
        () => {
          cancelled = true;
          reject(signal.reason);
        },
        { once: true },
      );
    });
  });

  onTestFinished(async () => {
    controller.abort();
    await local.close();
    await removeTerminalDirectory(root);
  }, 30000);

  await local.start();

  const pending = localRequest(config, "sessions.snapshot", {}, controller.signal).catch(
    (error: unknown) => error,
  );

  await received;
  controller.abort();
  const error = await pending;

  expect(error).toMatchObject({ code: "ABORT_ERR" });
  expect(error).not.toBeInstanceOf(OperationError);
  await expect.poll(() => cancelled).toBe(true);

  expect(await localRequest(config, "doctor", { value: "still alive" })).toEqual({
    value: "still alive",
  });
});
