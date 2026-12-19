import { onTestFinished, afterEach, expect, test, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  msysPath,
  sessionFiles,
  terminalPreset,
  tmux,
  tmuxBinary,
  tmuxEnvironment,
} from "@kiteline/shared/terminal/node";
import { recorderStartupCheckFailed, type TerminalSource } from "@kiteline/shared/protocol/ipc";
import { Control } from "../src/control.js";
import {
  terminalDirectory,
  removeTerminalDirectory,
  terminalShell,
  prepareTerminal,
} from "./support/terminal.js";

const config = vi.hoisted(() => {
  const options: { extra: string; binary?: string } = { extra: "" };

  return options;
});

vi.mock("@kiteline/shared/terminal/node", async (original) => {
  const actual = await original<typeof import("@kiteline/shared/terminal/node")>();

  return {
    ...actual,
    get tmuxBinary() {
      return config.binary ?? actual.tmuxBinary;
    },
    terminalPreset: (...args: Parameters<typeof actual.terminalPreset>) =>
      actual.terminalPreset(...args) + config.extra,
  };
});

afterEach(() => {
  config.extra = "";
  config.binary = undefined;
  vi.unstubAllEnvs();
});

const invalidConfiguration = "set -g definitely-invalid-option on\n";

// A new-session hook emits its own reply block, obscuring the startup check failure.
function useClientWithoutFlowControl(): void {
  const binary = process.platform === "win32" ? msysPath(tmuxBinary) : tmuxBinary;

  vi.stubEnv("KITELINE_TEST_TMUX_BINARY", binary);
  config.binary = fileURLToPath(new URL("./support/tmux-without-flow-control.sh", import.meta.url));
}

function controlFor(options: TerminalSource): Control {
  return new Control(
    options,
    { output: () => {}, resize: () => {}, restore: () => {}, dead: () => {}, fault: () => {} },
    3000,
  );
}

async function fixture(): Promise<{
  options: Extract<TerminalSource, { type: "create" }>;
  control(source?: TerminalSource): Control;
  startForegroundServer(): Promise<void>;
  close(): Promise<void>;
}> {
  const directory = await terminalDirectory();
  const socket = join(directory, "tmux.sock");

  const options: Extract<TerminalSource, { type: "create" }> = {
    type: "create",
    sessionId: "startup",
    workspaceId: "workspace",
    workspacePath: directory,
    socket,
    shell: terminalShell,
    cols: 80,
    rows: 24,
    historyLines: 100,
  };

  const stopServer = await prepareTerminal(options);

  if (process.platform !== "win32" && config.extra) {
    await writeFile(sessionFiles(directory).pendingConfig, terminalPreset(options));
  }

  const controls: Control[] = [];
  let foregroundServer: ReturnType<typeof spawn> | undefined;
  let serverClosed: Promise<void> | undefined;

  return {
    options,
    control(source: TerminalSource = options): Control {
      const control = controlFor(source);

      controls.push(control);

      return control;
    },
    async startForegroundServer(): Promise<void> {
      await writeFile(sessionFiles(directory).config, terminalPreset(options));

      foregroundServer = spawn(
        tmuxBinary,
        ["-D", "-S", socket, "-f", sessionFiles(directory).config, "-u"],
        { env: tmuxEnvironment(), stdio: "ignore" },
      );

      serverClosed = new Promise<void>((resolve) => foregroundServer!.on("close", () => resolve()));

      await expect
        .poll(() => tmux(socket, ["show-options", "-s", "-qv", "exit-empty"]))
        .toBe("off\n");
    },
    async close(): Promise<void> {
      try {
        for (const control of controls) {
          await control.close();
        }

        await tmux(socket, ["kill-server"]);
      } finally {
        foregroundServer?.kill("SIGKILL");
        await serverClosed;
        await stopServer();
        await removeTerminalDirectory(directory);
      }
    },
  };
}

test("real Control accepts flow control and a literal config-error reply", async () => {
  const f = await fixture();
  const control = f.control();

  onTestFinished(async () => {
    await f.close();
  }, 30000);

  await control.start();

  expect(await control.command("display-message -p -l '%config-error literal reply'")).toEqual([
    "%config-error literal reply",
  ]);
});

test("real Control rejects a client started without flow control", async () => {
  const f = await fixture();

  useClientWithoutFlowControl();

  onTestFinished(async () => {
    await f.close();
  }, 30000);

  await expect(f.control().start()).rejects.toMatchObject({
    code: recorderStartupCheckFailed,
    message: expect.stringContaining("flow-control"),
  });
});

test("real Control rejects invalid startup configuration", async () => {
  config.extra = invalidConfiguration;
  const f = await fixture();

  onTestFinished(async () => {
    await f.close();
  }, 30000);

  await expect(f.control().start()).rejects.toMatchObject({
    code: recorderStartupCheckFailed,
    message: expect.stringContaining("%config-error"),
  });
});

// Windows already starts a separately owned -D server in the invalid-configuration test.
test.skipIf(process.platform === "win32")(
  "real Control rejects a foreground server config error",
  async () => {
    config.extra = invalidConfiguration;
    const f = await fixture();

    onTestFinished(async () => {
      await f.close();
    }, 30000);

    await f.startForegroundServer();

    await expect(f.control().start()).rejects.toMatchObject({
      code: recorderStartupCheckFailed,
      message: expect.stringContaining("%config-error"),
    });
  },
);

test("recovery rejects missing flow control without replacing or killing the pane", async () => {
  const f = await fixture();

  onTestFinished(async () => {
    await f.close();
  }, 30000);

  const original = f.control();
  const identity = await original.start();
  const panePid = await tmux(f.options.socket, ["display-message", "-p", "#{pane_pid}"]);

  await original.close();
  useClientWithoutFlowControl();
  const recovered = f.control({ ...f.options, type: "recover", ...identity });

  await expect(recovered.start()).rejects.toMatchObject({
    code: recorderStartupCheckFailed,
    message: expect.stringContaining("flow-control"),
  });

  expect(await tmux(f.options.socket, ["display-message", "-p", "#{pane_pid}"])).toBe(panePid);

  expect((await tmux(f.options.socket, ["display-message", "-p", "#{pane_dead}"])).trim()).toBe(
    "0",
  );
});
