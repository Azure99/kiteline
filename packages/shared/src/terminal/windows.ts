import { writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { finished } from "node:stream/promises";
import type { CreateTerminal } from "../protocol/ipc.js";
import { spawnJob, type JobChild } from "../windows/job.js";
import { BytePrefix } from "../node/buffers.js";
import {
  msysPath,
  sessionFiles,
  terminalPreset,
  writePaneLaunch,
  tmux,
  tmuxBinary,
  tmuxEnvironment,
  tmuxServerMissing,
} from "./node.js";

export async function startTerminalServer(
  options: CreateTerminal,
  timeout: number,
  workspace: number,
): ReturnType<typeof startConfiguredServer> {
  const { config } = sessionFiles(dirname(options.socket));

  await writePaneLaunch(options, workspace);
  await writeFile(config, terminalPreset(options), { mode: 0o600 });

  return startConfiguredServer(options, timeout);
}

export async function startConfiguredServer(
  { socket, workspacePath }: Pick<CreateTerminal, "workspacePath" | "socket">,
  timeout: number,
): Promise<{ job: JobChild; drained: Promise<[void, void]>; readonly exited: boolean }> {
  const { config } = sessionFiles(dirname(socket));

  const server = await spawnJob(
    tmuxBinary,
    ["-D", "-S", msysPath(socket), "-f", msysPath(config), "-u"],
    {
      cwd: workspacePath,
      env: tmuxEnvironment(),
      stdio: ["ignore", "pipe", "pipe"],
      privateConsole: true,
    },
  );

  server.stdout!.resume();
  const stderr = new BytePrefix(8192);

  server.stderr!.on("data", (data: Buffer) => {
    stderr.append(data);
  });

  const drained = Promise.all([
    finished(server.stdout!, { writable: false, cleanup: true }),
    finished(server.stderr!, { writable: false, cleanup: true }),
  ]);

  void drained.catch(() => {});
  let exited = false;

  void server.exited.then(() => (exited = true));
  try {
    const signal = AbortSignal.timeout(timeout);

    while (true) {
      signal.throwIfAborted();
      if (exited) {
        throw new Error(stderr.text().trim() || "Terminal server exited during startup");
      }

      try {
        // The first client loads the preset; -D keeps an empty server alive.
        if (
          (
            await tmux(socket, ["show-options", "-s", "-v", "exit-empty"], {
              deadline: signal,
            })
          ).trim() === "off"
        ) {
          break;
        }
      } catch (error) {
        signal.throwIfAborted();
        if (!tmuxServerMissing(error)) {
          throw error;
        }
      }

      await delay(20, undefined, { signal });
    }

    return {
      job: server,
      drained,
      get exited(): boolean {
        return exited;
      },
    };
  } catch (error) {
    await server.stop();
    await drained;
    throw error;
  }
}
