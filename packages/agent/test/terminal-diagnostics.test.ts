import { tmpdir } from "node:os";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, expect, test, vi } from "vitest";
import { errorReply } from "@kiteline/shared/protocol";
import { killTerminalServer, tmux } from "@kiteline/shared/terminal/node";

interface Message {
  id: string;
  socket?: string;
  recorderPid?: number;
  pending?: boolean;
  error?: { code: string; message: string; outcome: string };
}

async function readTmuxClientPid(
  parent: number,
  socket: string,
  command: string,
): Promise<number | undefined> {
  const ids: string[] = (await readFile(`/proc/${parent}/task/${parent}/children`, "utf8"))
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  for (const id of ids) {
    const args: string = await readFile(`/proc/${id}/cmdline`, "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") {
          throw error;
        }

        return "";
      },
    );

    const argv: string[] = args.split("\0");

    if (argv.includes(socket) && argv.includes(command)) {
      return Number(id);
    }
  }
}

interface StalledCommand {
  command: "list-panes" | "kill-server";
  interruption: "SIGSTOP" | "SIGKILL";
}

test.skipIf(process.platform !== "linux").each<StalledCommand>([
  { command: "list-panes", interruption: "SIGSTOP" },
  { command: "list-panes", interruption: "SIGKILL" },
  { command: "kill-server", interruption: "SIGKILL" },
])(
  "a stalled $command client reports $interruption before its server resumes",
  async ({ command, interruption }: StalledCommand): Promise<void> => {
    const directory: string = await mkdtemp(join(tmpdir(), "kt-command-"));
    const socket: string = join(directory, "tmux.sock");
    const controller: AbortController = new AbortController();
    let serverPid: number | undefined;

    try {
      await tmux(socket, ["new-session", "-d", "/bin/sh"]);
      serverPid = Number(await tmux(socket, ["display-message", "-p", "#{pid}"]));
      expect(serverPid).toBeGreaterThan(0);
      process.kill(serverPid, "SIGSTOP");

      const polling: { interval: number; timeout: number } = { interval: 10, timeout: 2_000 };
      let failure: unknown;

      const request: Promise<unknown> =
        command === "kill-server"
          ? killTerminalServer(socket, controller.signal)
          : tmux(socket, [command], { deadline: controller.signal });

      const settled: Promise<unknown> = request.catch((error: unknown): void => {
        failure = error;
      });

      const clientPid: number = await vi.waitUntil(
        (): Promise<number | undefined> => readTmuxClientPid(process.pid, socket, command),
        polling,
      );

      process.kill(clientPid, interruption);
      if (interruption === "SIGSTOP") {
        controller.abort();
        await expect.poll((): unknown => failure, polling).toMatchObject({ name: "AbortError" });
      } else {
        await expect
          .poll((): unknown => failure, polling)
          .toMatchObject({
            code: "command_failed",
            message: "tmux exited with signal SIGKILL",
          });
      }

      await settled;

      const expectedOutcome: "unknown" | "failed" =
        command === "kill-server" ? "unknown" : "failed";

      expect(errorReply("interrupted", failure).outcome).toBe(expectedOutcome);

      expect(await readTmuxClientPid(process.pid, socket, command)).toBeUndefined();
    } finally {
      controller.abort();
      if (serverPid) {
        process.kill(serverPid, "SIGKILL");
      }

      await rm(directory, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "a late cleanup failure reaches Agent stderr without replacing a later recorder exit reason",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "kiteline-terminal-diagnostics-"));

    const child = fork(
      fileURLToPath(new URL("./support/terminal-diagnostics-child.mjs", import.meta.url)),
      [directory],
      { silent: true },
    );

    const closed = once(child, "exit");
    const messages: Message[] = [];
    let stderr = "";

    child.on("message", (message: Message) => messages.push(message));
    child.stderr!.on("data", (data: Buffer) => (stderr += data.toString()));
    let stoppedServer: number | undefined;
    let stoppedRecorder: number | undefined;
    const polling: { interval: number; timeout: number } = { timeout: 5000, interval: 20 };

    try {
      const ready: Message = await vi.waitUntil(
        (): Message | undefined =>
          messages.find((message: Message): boolean => message.id === "ready"),
        polling,
      );

      const { socket, recorderPid } = ready;

      assert(socket !== undefined && recorderPid !== undefined);
      const serverPid: number = Number(await tmux(socket, ["display-message", "-p", "#{pid}"]));

      expect(serverPid).toBeGreaterThan(0);
      process.kill(serverPid, "SIGSTOP");
      stoppedServer = serverPid;

      child.send({
        type: "send",
        id: "timed-out-send",
        text: "UNCONFIRMED",
        timeoutMs: 1500,
      });

      await expect
        .poll(
          (): Promise<number | undefined> => readTmuxClientPid(recorderPid, socket, "load-buffer"),
          {
            timeout: 1000,
            interval: 10,
          },
        )
        .toBeDefined();

      await expect
        .poll(() => messages.find((message) => message.id === "timed-out-send"), polling)
        .toMatchObject({
          error: { code: "timeout", outcome: "unknown" },
        });

      process.kill(serverPid, "SIGKILL");
      stoppedServer = undefined;
      const diagnostic: string = `Could not delete input buffer kiteline-web-input on ${socket}: `;

      // The delete-buffer client can connect just before SIGKILL or find the server already gone.
      await expect
        .poll(
          (): string | undefined =>
            stderr.split("\n").find((line: string): boolean => line.startsWith(diagnostic)),
          polling,
        )
        .toBeOneOf([
          `${diagnostic}no server running on ${socket}`,
          `${diagnostic}server exited unexpectedly`,
        ]);

      expect(child.exitCode).toBe(null);
      expect((): boolean => process.kill(recorderPid, 0)).not.toThrow();

      expect(messages.filter((message) => message.id === "timed-out-send")).toEqual([
        expect.objectContaining({
          error: expect.objectContaining({ code: "timeout", outcome: "unknown" }),
        }),
      ]);

      process.kill(recorderPid, "SIGSTOP");
      stoppedRecorder = recorderPid;
      child.send({ type: "pending-end", id: "killed-recorder" });

      await expect
        .poll(() => messages.find((message) => message.id === "killed-recorder"), polling)
        .toMatchObject({ pending: true });

      process.kill(recorderPid, "SIGKILL");
      stoppedRecorder = undefined;

      await expect
        .poll(
          () => messages.find((message) => message.id === "killed-recorder" && !message.pending),
          polling,
        )
        .toMatchObject({
          error: {
            code: "recording_unavailable",
            message: "Terminal recorder exited with signal SIGKILL",
            outcome: "unknown",
          },
        });
    } finally {
      if (stoppedServer !== undefined) {
        process.kill(stoppedServer, "SIGCONT");
      }

      if (stoppedRecorder !== undefined) {
        process.kill(stoppedRecorder, "SIGCONT");
      }

      if (child.connected) {
        child.send({ type: "close" });
      }

      try {
        expect(await closed).toEqual([0, null]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  },
  15000,
);

test.skipIf(process.platform !== "linux").each([
  { name: "the exit code", invalidReply: false },
  { name: "an existing protocol failure", invalidReply: true },
])("recorder startup forwards stderr and reports $name", async ({ invalidReply }) => {
  const directory = await mkdtemp(join(tmpdir(), "kiteline-terminal-diagnostics-"));
  const marker = "RECORDER_FATAL_FIXTURE";
  const invalidJson = "NOT_JSON";

  await writeFile(
    join(directory, "recorder-preload.cjs"),
    `const { writeSync } = require("node:fs");
writeSync(2, ${JSON.stringify(marker + "\n")});
${invalidReply ? `writeSync(1, ${JSON.stringify(invalidJson + "\n")});` : ""}
process.exit(3);
`,
  );

  const child = fork(
    fileURLToPath(new URL("./support/terminal-diagnostics-child.mjs", import.meta.url)),
    [directory, "preload"],
    { silent: true },
  );

  const closed = once(child, "close");
  const messages: Message[] = [];
  let stderr = "";

  child.on("message", (message: Message) => messages.push(message));
  child.stderr!.on("data", (data: Buffer) => (stderr += data.toString()));
  try {
    expect(await closed).toEqual([0, null]);
    expect(stderr).toContain(marker);

    expect(messages).toEqual([
      {
        id: "create",
        error: {
          code: "recording_unavailable",
          message: invalidReply
            ? expect.stringContaining("is not valid JSON")
            : "Terminal recorder exited with code 3",
          outcome: "unknown",
        },
      },
    ]);

    if (invalidReply) {
      expect(messages[0]!.error!.message).toContain(invalidJson);
    }

    expect(messages[0]!.error!.message).not.toContain(marker);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
