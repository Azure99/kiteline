import { spawnSync } from "node:child_process";
import { msysPath } from "@kiteline/shared/terminal/node";

const options = JSON.parse(process.argv[2]);

function tmux(arguments_) {
  const socket = process.platform === "win32" ? msysPath(options.socket) : options.socket;

  const result = spawnSync(options.binary, ["-S", socket, ...arguments_], {
    encoding: "utf8",
    env: process.env,
  });

  if (result.error) {
    throw result.error;
  }

  if (result.status !== 0) {
    throw new Error(result.stderr || `tmux exited ${result.status}`);
  }

  return result.stdout;
}

tmux(["send-keys", "-t", "kiteline", options.command, "Enter"]);
const deadline = Date.now() + 10000;

while (tmux(["display-message", "-p", "#{pane_dead}"]).trim() !== "1") {
  if (Date.now() >= deadline) {
    throw new Error("The pane did not finish before the termination request");
  }

  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}

if (options.fail) {
  process.stderr.write("Controlled termination failure after natural exit\n");
  process.exitCode = 23;
} else {
  const result = spawnSync(options.binary, options.arguments, {
    env: process.env,
    stdio: "inherit",
  });

  if (result.error) {
    throw result.error;
  }

  process.exitCode = result.status ?? 1;
}
