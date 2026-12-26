import { access, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished } from "vitest";
import { msysPath, tmux, tmuxSession } from "@kiteline/shared/terminal/node";
import type { CreateTerminal, TerminalSource } from "@kiteline/shared/protocol/ipc";
import { limits, type TerminalNotice } from "@kiteline/shared/protocol";
import { Control } from "../../src/control.js";
import { Model } from "../../src/model.js";
import {
  terminalDirectory,
  removeTerminalDirectory,
  terminalShell,
  prepareTerminal,
  terminalCommand,
} from "./terminal.js";

export interface ObservationFixture {
  model: Model;
  control: Control;
  write(bytes: Buffer | string): Promise<void>;
  received(): Promise<string>;
  sendKey(): Promise<string[]>;
  resizePane(width: number, height: number): Promise<void>;
}

// ConPTY emits startup sequences and buffers partial characters. For exact byte
// samples, attach the real recorder to an MSYS producer on the tmux PTY.
async function startMsysProducer(options: CreateTerminal): Promise<TerminalSource> {
  const script: string = fileURLToPath(new URL("./emit-raw.sh", import.meta.url));

  const identity: string = await tmux(options.socket, [
    "new-session",
    "-dP",
    "-F",
    "#{pane_id} #{window_id}",
    "-s",
    tmuxSession,
    "-x",
    String(options.cols),
    "-y",
    String(options.rows),
    "/usr/bin/bash",
    msysPath(script),
    msysPath(options.workspacePath),
  ]);

  const [paneId, windowId] = identity.trim().split(" ");

  if (!paneId || !windowId) {
    throw new Error("Missing observation pane identity");
  }

  return { ...options, type: "recover", paneId, windowId };
}

export async function startObservation({
  cols = 10,
  rows = 3,
  historyLines = 100,
  output = "native",
  notice,
}: {
  cols?: number;
  rows?: number;
  historyLines?: number;
  output?: "native" | "literal";
  notice?: (report: TerminalNotice) => void;
} = {}): Promise<ObservationFixture> {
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

  onTestFinished(async (): Promise<void> => {
    await stopServer();
    await removeTerminalDirectory(directory);
  }, 30000);

  const useMsys: boolean = process.platform === "win32" && output === "literal";
  const source: TerminalSource = useMsys ? await startMsysProducer(options) : options;
  const faults: Error[] = [];
  let pending: { remaining: number; resolve: () => void } | undefined;

  const control = new Control(
    source,
    {
      output(data) {
        model.output(data);
        if (pending) {
          pending.remaining -= data.length;
          if (pending.remaining <= 0) {
            pending.resolve();
            pending = undefined;
          }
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
    limits.interactionTimeout,
  );

  const model = new Model(options, { notice }, control);

  onTestFinished(async (): Promise<void> => {
    await control.close();
    await model.dispose();
    await tmux(socket, ["kill-server"]);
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

  let batch: number = 0;

  async function write(bytes: Buffer | string): Promise<void> {
    const data = Buffer.from(bytes);

    await writeFile(join(directory, "next.bin"), data);

    const delivered = new Promise<void>((resolve) => {
      pending = { remaining: data.length, resolve };
    });

    const destination: string = useMsys ? `output-${batch}.bin` : "output.bin";

    batch++;
    await rename(join(directory, "next.bin"), join(directory, destination));
    await delivered;
    // Reports from the same PTY read follow the raw control output.
    await control.command("display-message -p '#{pane_id}'");
  }

  return {
    model,
    control,
    write,
    received: () => readFile(join(directory, "received"), "utf8"),
    sendKey: () => control.command("send-keys -l z"),
    async resizePane(width: number, height: number): Promise<void> {
      await control.resize(width, height);
      await model.waitForSize(width, height, control.schedule, control.signal);
    },
  };
}
