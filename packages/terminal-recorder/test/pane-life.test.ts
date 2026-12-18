import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { readPaneLife, sessionFiles } from "@kiteline/shared/terminal/node";
import { terminalDirectory, removeTerminalDirectory } from "./support/terminal.js";

test.each(["", "unexpected", "2", "1 -1", "1 not-a-status", "1 7\n0"])(
  "an unrecognized pane life reply remains distinguishable: %j",
  (reply) => {
    expect(readPaneLife("unused/tmux.sock", reply)).toBeUndefined();
  },
);

test.each(["0", "0 ", "0 7"])("a running pane has no exit code: %j", (reply) => {
  expect(readPaneLife("unused/tmux.sock", reply)).toEqual({ alive: true, exitCode: null });
});

test.skipIf(process.platform === "win32").each([
  { reply: "1", exitCode: null },
  { reply: "1 ", exitCode: null },
  { reply: "1 0", exitCode: 0 },
  { reply: "1 7\n", exitCode: 7 },
  { reply: "1 4294967295", exitCode: 0xffffffff },
  { reply: "1 4294967296", exitCode: null },
  { reply: "1 999999999999999999999999999999999999999", exitCode: null },
])("a dead pane reports only a valid DWORD exit status: $reply", ({ reply, exitCode }) => {
  expect(readPaneLife("unused/tmux.sock", reply)).toEqual({ alive: false, exitCode });
});

test.skipIf(process.platform !== "win32")(
  "a dead Windows pane uses the published DWORD and leaves a missing exit code unknown",
  async () => {
    const directory = await terminalDirectory();

    onTestFinished(() => removeTerminalDirectory(directory));
    const { socket, paneExit } = sessionFiles(directory);

    expect(readPaneLife(socket, "1 7")).toEqual({ alive: false, exitCode: null });
    const status = Buffer.alloc(4);

    status.writeUInt32LE(0xc0000005);
    await writeFile(paneExit, status);
    expect(readPaneLife(socket, "1 7")).toEqual({ alive: false, exitCode: 0xc0000005 });
    expect(readPaneLife(socket, "1")).toEqual({ alive: false, exitCode: 0xc0000005 });

    expect(readPaneLife(join(directory, "other", "tmux.sock"), "1 7")).toEqual({
      alive: false,
      exitCode: null,
    });
  },
);
