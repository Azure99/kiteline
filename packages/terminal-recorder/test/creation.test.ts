import { onTestFinished, expect, test } from "vitest";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TerminalSource } from "@kiteline/shared/protocol/ipc";
import { writePendingTerminalConfig, tmux } from "@kiteline/shared/terminal/node";
import { BytePrefix } from "@kiteline/shared/node/buffers";
import { Control } from "../src/control.js";
import {
  terminalDirectory,
  removeTerminalDirectory,
  terminalShell,
  prepareTerminal,
  nodeCommand,
} from "./support/terminal.js";

const execute = promisify(execFile);

// Linux alone applies oom_score_adj to panes.
test.skipIf(process.platform !== "linux")(
  "an unwritable OOM adjustment stays silent and still executes the shell",
  async () => {
    const root = await terminalDirectory();

    onTestFinished(async () => {
      await removeTerminalDirectory(root);
    }, 30000);

    const preload = join(root, "deny-oom-adjustment.so");

    await execute("cc", [
      "-shared",
      "-fPIC",
      "-Wall",
      "-Wextra",
      "-Werror",
      fileURLToPath(new URL("./support/deny-oom-adjustment.c", import.meta.url)),
      "-ldl",
      "-o",
      preload,
    ]);

    const { stdout } = await execute(
      process.execPath,
      [fileURLToPath(new URL("./support/oom-adjustment-child.ts", import.meta.url)), root],
      {
        timeout: 5000,
        env: {
          ...process.env,
          LD_PRELOAD: preload,
          KITELINE_TEST_OOM_DENIED_PATH: join(root, "denied-marker"),
        },
      },
    );

    expect(JSON.parse(stdout)).toEqual({
      denied: "EACCES",
      exitCode: 37,
      result: "EXECUTED",
      output: "SHELL-STARTED",
    });
  },
);

// tmux acknowledges the pane before the shell and the invoked Node process finish starting.
const shellCommandCompletionTimeoutMs = 5000;
const literalWorkspaceCaseTimeoutMs = 15000;
const failureOutputMaximumBytes = 8 * 1024;

for (const name of ["C#Sharp", "literal#(printf changed)", "end;", "space ' \" $"]) {
  // Windows filenames cannot contain a double quote; the other literal names run on both hosts.
  test.skipIf(process.platform === "win32" && name.includes('"'))(
    `Shell starts in the literal workspace ${name}`,
    async () => {
      const root = await terminalDirectory();
      const workspacePath = join(root, name);
      const socket = join(root, "tmux.sock");

      await mkdir(workspacePath);

      const options = {
        type: "create" as const,
        sessionId: "literal",
        workspaceId: "workspace",
        socket,
        workspacePath,
        shell: terminalShell,
        cols: 80,
        rows: 24,
        historyLines: 100,
      };

      const faults: Error[] = [];
      const paneDeaths: { exitCode: number | null }[] = [];
      const output = new BytePrefix(failureOutputMaximumBytes);
      const stopServer = await prepareTerminal(options);

      const control = new Control(
        options,
        {
          output: (data) => output.append(data),
          resize: () => {},
          report: () => {},
          dead: (exitCode) => paneDeaths.push({ exitCode }),
          fault: (error) => faults.push(error),
        },
        3000,
      );

      onTestFinished(async () => {
        try {
          await control.close();
          await tmux(socket, ["kill-server"]);
        } finally {
          await stopServer();
          await removeTerminalDirectory(root);
        }
      }, 30000);

      await control.start();

      const command = nodeCommand(
        "require('node:fs').writeFileSync('identity.json', JSON.stringify({ " +
          "cwd: process.cwd(), workspace: process.env.KITELINE_WORKSPACE_ID, " +
          "session: process.env.KITELINE_SESSION_ID }))",
      );

      await tmux(socket, ["send-keys", "-l", command]);
      await tmux(socket, ["send-keys", "Enter"]);
      try {
        await expect
          .poll(
            async () => JSON.parse(await readFile(join(workspacePath, "identity.json"), "utf8")),
            { timeout: shellCommandCompletionTimeoutMs },
          )
          .toEqual({ cwd: workspacePath, workspace: "workspace", session: "literal" });
      } catch (error) {
        console.error("Literal workspace command did not produce its identity:", {
          workspacePath,
          socket,
          command,
          identity: control.identity,
          paneDeaths,
          faults: faults.map((fault) => ({ message: fault.message, stack: fault.stack })),
          output: output.text(),
          outputTruncated: output.truncated,
        });

        throw error;
      }

      expect(faults).toEqual([]);
    },
    literalWorkspaceCaseTimeoutMs,
  );
}

// These shortcut fixtures run through a symlink to /bin/bash.
test.skipIf(process.platform === "win32").each([
  { command: "printf %s \\;", result: ";" },
  { command: "printf OK;", result: "OK" },
  // Bash reports 128 + SIGPIPE for the writer. It cannot trap a signal ignored at startup.
  { command: 'yes ready | head -n 1; printf %s "${PIPESTATUS[0]}"', result: "ready\n141" },
  { command: "trap 'printf handled' XFSZ; kill -XFSZ $$", result: "handled" },
])("Bash shortcut syntax and signals: $command", async ({ command, result }) => {
  const root = await terminalDirectory();
  const workspacePath = join(root, "C#Sharp;");
  const shell = join(root, "shell;");
  const socket = join(root, "tmux.sock");
  const faults: Error[] = [];
  let end!: (code: number | null) => void;
  const ended = new Promise<number | null>((resolve) => (end = resolve));

  const options: TerminalSource = {
    type: "create",
    sessionId: "shortcut",
    workspaceId: "workspace",
    socket,
    workspacePath,
    shell,
    command: `pwd > cwd.txt; exec > result.txt; ${command}`,
    cols: 200,
    rows: 24,
    historyLines: 100,
  };

  const control = new Control(
    options,
    {
      output: () => {},
      resize: () => {},
      report: () => {},
      dead: end,
      fault: (error) => faults.push(error),
    },
    3000,
  );

  onTestFinished(async () => {
    control.dispose();
    await tmux(socket, ["kill-server"]).catch(() => {});
    await removeTerminalDirectory(root);
  }, 30000);

  await mkdir(workspacePath);
  await symlink("/bin/bash", shell);
  await writePendingTerminalConfig(options);
  await control.start();
  expect(await ended).toBe(0);
  expect(await readFile(join(workspacePath, "cwd.txt"), "utf8")).toBe(`${workspacePath}\n`);
  expect(await readFile(join(workspacePath, "result.txt"), "utf8")).toBe(result);
  expect(faults).toEqual([]);
});

// The script observes the argv delivered to the configured shell before starting the real shell.
test.skipIf(process.platform === "win32").each([undefined, "printf 'done;'; exit 37"])(
  "shell argv and exit status survive the pane wrapper: %s",
  async (command) => {
    const root = await terminalDirectory();
    const shell = join(root, "shell space;");
    const socket = join(root, "tmux.sock");

    await writeFile(shell, '#!/bin/sh\nprintf "%s\\0" "$@" > shell-args\nexec /bin/bash "$@"\n', {
      mode: 0o700,
    });

    let end!: (code: number | null) => void;
    const ended = new Promise<number | null>((resolve) => (end = resolve));

    const options: TerminalSource = {
      type: "create",
      sessionId: "argv",
      workspaceId: "workspace",
      socket,
      workspacePath: root,
      shell,
      command,
      cols: 80,
      rows: 24,
      historyLines: 100,
    };

    const control = new Control(
      options,
      { output: () => {}, resize: () => {}, report: () => {}, dead: end, fault: () => {} },
      3000,
    );

    onTestFinished(async () => {
      await control.close();
      await tmux(socket, ["kill-server"]);
      await removeTerminalDirectory(root);
    }, 30000);

    await writePendingTerminalConfig(options);
    await control.start();

    await expect
      .poll(() => readFile(join(root, "shell-args"), "utf8"))
      .toBe(command === undefined ? "-l\0" : `-lc\0${command}\0`);

    if (command !== undefined) {
      expect(await ended).toBe(37);
    } else if (process.platform === "linux") {
      const ids = (await tmux(socket, ["display-message", "-p", "#{pid} #{pane_pid}"]))
        .trim()
        .split(" ");

      const clients = (await tmux(socket, ["list-clients", "-F", "#{client_pid}"]))
        .trim()
        .split("\n");

      const adjustment = (pid: string) =>
        readFile(`/proc/${pid}/oom_score_adj`, "utf8").then(Number);

      const inherited = await adjustment(String(process.pid));

      expect(await adjustment(ids[0]!)).toBe(inherited);
      expect(await adjustment(ids[1]!)).toBe(500);
      for (const pid of clients) {
        expect(await adjustment(pid)).toBe(inherited);
      }

      await tmux(socket, ["send-keys", "-l", "cat /proc/self/oom_score_adj > child-adj"]);
      await tmux(socket, ["send-keys", "Enter"]);
      await expect.poll(() => readFile(join(root, "child-adj"), "utf8")).toBe("500\n");
    }
  },
);
