import { closeSync, openSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { TerminalSource } from "@kiteline/shared/protocol/ipc";
import { writePendingTerminalConfig, tmux } from "@kiteline/shared/terminal/node";
import { Control } from "../../dist/control.js";

const directory = process.argv[2];

if (!directory) {
  throw new Error("Expected the terminal directory");
}

const socket = join(directory, "tmux.sock");
let output = "";
let finish!: (code: number | null) => void;
const ended = new Promise<number | null>((resolve) => (finish = resolve));

const options: TerminalSource = {
  type: "create",
  sessionId: "oom-failure",
  workspaceId: "workspace",
  socket,
  workspacePath: directory,
  shell: "/bin/sh",
  command:
    'cat "$KITELINE_TEST_OOM_DENIED_PATH" > oom-denied; printf SHELL-STARTED; printf EXECUTED > shell-result; exit 37',
  cols: 80,
  rows: 24,
  historyLines: 100,
};

const control = new Control(
  options,
  {
    output: (data) => (output += data.toString()),
    resize: () => {},
    report: () => {},
    dead: finish,
    fault: () => {},
  },
  3000,
);

const workspace = openSync(options.workspacePath, "r");

try {
  await writePendingTerminalConfig(options, workspace);
  await control.start();
  const exitCode = await ended;
  const result = await readFile(join(directory, "shell-result"), "utf8");
  const denied = await readFile(join(directory, "oom-denied"), "utf8");

  console.log(JSON.stringify({ denied, exitCode, result, output }));
} finally {
  closeSync(workspace);
  await control.close();
  await tmux(socket, ["kill-server"]);
}
