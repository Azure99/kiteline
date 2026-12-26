import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { sessionFiles, workspaceIdentity, type PaneLaunch } from "./node.js";

const linuxPaneOomScoreAdjustment = 500;

async function main() {
  const launch = JSON.parse(await readFile(process.argv[2]!, "utf8")) as PaneLaunch;
  const pane = process.env.TMUX_PANE;

  if (!pane) {
    throw new Error("Terminal pane identity is missing");
  }

  const files = sessionFiles(dirname(process.argv[2]!));

  // The agent keeps the original directory open. Verify both paths after
  // tmux chdir so a renamed working directory cannot pass the check.
  try {
    const root = launch.workspaceRoot;

    if (root && workspaceIdentity(root.path) !== root.identity) {
      throw new Error("Terminal workspace root changed before launch");
    }

    if (
      workspaceIdentity(".") !== launch.workspaceIdentity ||
      workspaceIdentity(launch.workspacePath) !== launch.workspaceIdentity
    ) {
      throw new Error("Terminal workspace directory changed before launch");
    }
  } catch (error) {
    writeFileSync(files.launchRejected, "", { flag: "wx" });
    throw error;
  }

  writeFileSync(files.launchAllowed, "", { flag: "wx" });
  if (process.platform !== "win32") {
    if (process.platform === "linux") {
      try {
        writeFileSync("/proc/self/oom_score_adj", String(linuxPaneOomScoreAdjustment));
      } catch {
        // An unprivileged process can be forbidden from setting the OOM score.
      }
    }

    // exec resets caught signals to their defaults but preserves Node's ignored signals.
    process.on("SIGPIPE", () => {});
    process.on("SIGXFSZ", () => {});
    process.execve!(launch.shell, [launch.shell, ...launch.args], process.env);
  }

  process.on("SIGINT", () => {});
  process.on("SIGBREAK", () => {});

  const environment = {
    ...launch.environment,
    TERM: process.env.TERM,
    TMUX: process.env.TMUX,
    TMUX_PANE: pane,
  };

  const child = spawn(launch.shell, launch.args, { stdio: "inherit", env: environment });
  let failed = false;

  child.on("error", (error) => {
    failed = true;
    console.error(error.message);
  });

  child.on("close", (code, signal) => {
    if (
      failed ||
      signal ||
      code === null ||
      !Number.isInteger(code) ||
      code < 0 ||
      code > 0xffffffff
    ) {
      process.exitCode = 1;

      return;
    }

    try {
      const status = Buffer.allocUnsafe(4);

      status.writeUInt32LE(code);
      writeFileSync(files.paneExit, status, { mode: 0o600 });
    } catch (error) {
      console.error("Could not publish the terminal exit code:", error);
      process.exitCode = 1;
    }
  });
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
