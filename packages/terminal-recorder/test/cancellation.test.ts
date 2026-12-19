import { spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { readLines } from "@kiteline/shared/protocol/stdio";
import { tmux, tmuxServerMissing } from "@kiteline/shared/terminal/node";
import type {
  RecorderMessage,
  RecorderRequest,
  CreateTerminal,
} from "@kiteline/shared/protocol/ipc";
import {
  terminalDirectory,
  removeTerminalDirectory,
  terminalShell,
  prepareTerminal,
  nodeCommand,
} from "./support/terminal.js";

const cancellationTestTimeoutMs: number = 10_000;

async function verifyInterruptedCreations(action: "cancelCreate" | "end"): Promise<void> {
  const root = await terminalDirectory();

  onTestFinished(() => removeTerminalDirectory(root), 30000);

  const child = spawn(
    process.execPath,
    [
      resolve("packages/terminal-recorder/dist/main.js"),
      "--agent",
      JSON.stringify({
        terminalInputBytes: 65536,
      }),
    ],
    { stdio: "pipe" },
  );

  const closed = new Promise<void>((resolve) => child.on("close", () => resolve()));

  onTestFinished(async () => {
    child.kill("SIGKILL");
    await closed;
  });

  const replies = new Map<string, (message: RecorderMessage) => void>();
  const messages: RecorderMessage[] = [];

  child.stderr.resume();

  readLines(
    child.stdout,
    (line) => {
      const message = JSON.parse(line.toString()) as RecorderMessage;

      messages.push(message);
      if (message.type === "reply") {
        replies.get(message.reply.id)?.(message);
      }
    },
    (error) => {
      throw error;
    },
  );

  const wait = (id: string) => new Promise<RecorderMessage>((resolve) => replies.set(id, resolve));

  const send = (...values: RecorderRequest[]) =>
    child.stdin.write(values.map((value) => JSON.stringify(value) + "\n").join(""));

  const source = async (
    name: string,
    command: string,
  ): Promise<CreateTerminal & { type: "create" }> => {
    const directory = join(root, name);

    await mkdir(directory);

    const options: CreateTerminal & { type: "create" } = {
      type: "create",
      sessionId: "one",
      socket: join(directory, "tmux.sock"),
      workspaceId: "workspace",
      workspacePath: directory,
      shell: terminalShell,
      command,
      cols: 80,
      rows: 24,
      historyLines: 100,
    };

    const stopServer = await prepareTerminal(options);

    onTestFinished(stopServer);

    onTestFinished(async () => {
      try {
        await tmux(options.socket, ["kill-server"]);
      } catch (error) {
        if (!tmuxServerMissing(error)) {
          throw error;
        }
      }
    });

    return options;
  };

  const first = await source(
    "first",
    nodeCommand("require('node:fs').writeFileSync('late.txt', 'late')"),
  );

  const live = await source("live", nodeCommand("setInterval(() => {}, 60000)"));

  const next = await source(
    "next",
    nodeCommand("require('node:fs').writeFileSync('late.txt', 'late')"),
  );

  function interruptCreation(request: { id: string; createId: string }): RecorderRequest {
    if (action === "end") {
      return { type: "end", id: request.id, sessionId: "one" };
    }

    return { type: "cancelCreate", ...request, sessionId: "one" };
  }

  function checkCancellationBeforeReply(createId: string, message: RecorderMessage): void {
    const earlier: RecorderMessage[] = messages.slice(0, messages.indexOf(message));

    expect(earlier).toContainEqual(
      expect.objectContaining({
        reply: expect.objectContaining({
          id: createId,
          outcome: "failed",
          error: expect.objectContaining({ code: "cancelled" }),
        }),
      }),
    );

    if (action === "end") {
      expect(message).toMatchObject({
        reply: { outcome: "failed", error: { code: "recording_unavailable" } },
      });
    } else {
      expect(message).toMatchObject({ reply: { outcome: "succeeded" } });
    }
  }

  try {
    const cancelled = wait("cancel-first");

    send({ ...first, id: "first" }, interruptCreation({ id: "cancel-first", createId: "first" }));

    checkCancellationBeforeReply("first", await cancelled);

    const created = wait("live");

    send({ ...live, id: "live" });
    expect(await created).toMatchObject({ reply: { outcome: "succeeded" } });
    const retired = wait("cancel-live");
    const nextCancelled = wait("cancel-next");

    send(
      { type: "cancelCreate", id: "cancel-live", sessionId: "one", createId: "live" },
      { ...next, id: "next" },
      interruptCreation({ id: "cancel-next", createId: "next" }),
    );

    expect(await retired).toMatchObject({ reply: { outcome: "succeeded" } });
    checkCancellationBeforeReply("next", await nextCancelled);
  } finally {
    child.stdin.end();
    await closed;
  }

  if (process.platform !== "win32") {
    for (const pending of [first, next]) {
      await expect(tmux(pending.socket, ["list-panes"])).rejects.toSatisfy(tmuxServerMissing);
    }
  }

  for (const name of ["first", "next"]) {
    await expect(readFile(join(root, name, "late.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  }
}

test(
  "create cancellation fences both same-chunk admission and a retiring recording",
  (): Promise<void> => verifyInterruptedCreations("cancelCreate"),
  cancellationTestTimeoutMs,
);

test(
  "end prevents a pending create from starting in the same chunk or after a previous recording retires",
  (): Promise<void> => verifyInterruptedCreations("end"),
  cancellationTestTimeoutMs,
);
