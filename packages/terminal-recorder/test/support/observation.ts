import { access, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished } from "vitest";
import { tmux } from "@kiteline/shared/terminal/node";
import type { TerminalNotice } from "@kiteline/shared/protocol";
import { Control } from "../../src/control.js";
import { Model } from "../../src/model.js";
import {
  terminalDirectory,
  removeTerminalDirectory,
  terminalShell,
  prepareTerminal,
  terminalCommand,
} from "./terminal.js";

export async function startObservation({
  cols = 10,
  rows = 3,
  historyLines = 100,
  notice,
}: {
  cols?: number;
  rows?: number;
  historyLines?: number;
  notice?: (report: TerminalNotice) => void;
} = {}) {
  const directory = await terminalDirectory();
  const socket = join(directory, "tmux.sock");
  const producer = fileURLToPath(new URL("./emit-bytes.mjs", import.meta.url));

  const options = {
    type: "create" as const,
    sessionId: "observed",
    workspaceId: "workspace",
    workspacePath: directory,
    shell: terminalShell,
    command: terminalCommand([process.execPath, producer]),
    cols,
    rows,
    historyLines,
    socket,
  };

  const stopServer = await prepareTerminal(options);
  const faults: Error[] = [];
  let observed = 0;
  let drained: (() => void) | undefined;
  let expected = 0;

  const control = new Control(
    options,
    {
      output(data) {
        model.output(data);
        observed += data.length;
        if (observed >= expected) {
          drained?.();
        }
      },
      report(code, body) {
        model.report(code, body);
      },
      resize(width, height) {
        model.resize(width, height);
      },
      dead(exitCode) {
        faults.push(new Error(`Test producer exited (${exitCode})`));
      },
      fault(error) {
        faults.push(error);
      },
    },
    5000,
  );

  const model = new Model(options, { notice }, control);

  onTestFinished(async () => {
    try {
      await control.close();
      await model.dispose();
      await tmux(socket, ["kill-server"]);
    } finally {
      await stopServer();
      await removeTerminalDirectory(directory);
    }

    expect(faults).toEqual([]);
  }, 30000);

  await control.start();

  await expect
    .poll(
      async () => {
        await access(join(directory, "ready"));

        return true;
      },
      { timeout: 5000 },
    )
    .toBe(true);

  return Object.assign(model, {
    async write(bytes: Buffer | string) {
      const data = Buffer.from(bytes);

      await writeFile(join(directory, "next.bin"), data);
      expected = observed + data.length;

      const delivered = new Promise<void>((resolve) => {
        drained = resolve;
      });

      await rename(join(directory, "next.bin"), join(directory, "output.bin"));
      await delivered;
      drained = undefined;
      // Reports from the same PTY read follow the raw control output.
      await control.command("display-message -p '#{pane_id}'");
    },
    received: () => readFile(join(directory, "received"), "utf8"),
    sendKey: () => control.command("send-keys -l z"),
    disableInput: () => control.command("select-pane -d"),
    async resizePane(width: number, height: number) {
      await control.resize(width, height);
      await model.waitForSize(width, height, control.schedule, control.signal);
    },
  });
}
