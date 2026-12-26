import { inspect } from "node:util";
import {
  help,
  guide,
  parse,
  reportFailure,
  jsonRequested,
  writeResult,
  CliInputError,
} from "@kiteline/shared/node/cli";
import { AppError, appVersion } from "@kiteline/shared/protocol";
import { agentConfig, privateDirectory, readIdentity, type AgentConfig } from "./config.js";
import type { Agent } from "./agent.js";
import { checkPrerequisites, checkWindowsShell, checkTerminalRuntime } from "./prerequisites.js";
import { lockAgentRuntime, lockAgentState } from "./state-lock.js";

async function cliConfig(): Promise<AgentConfig> {
  try {
    return await agentConfig();
  } catch (error) {
    throw CliInputError.from(error);
  }
}

// Load command modules on demand so frequent local commands skip the agent runtime.
// Write each dynamic import target as a string literal; scripts/verify-modules.mjs loads them all.
async function runAgent(): Promise<void> {
  let stopping = false;
  let agent: Agent | undefined;
  let releaseState: (() => Promise<void>) | undefined;
  let releaseRuntime: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;

  const signals: NodeJS.Signals[] =
    process.platform === "win32" ? ["SIGINT", "SIGBREAK"] : ["SIGINT", "SIGTERM", "SIGHUP"];

  const close = () => {
    if (closing) {
      return closing;
    }

    stopping = true;
    const cleanup = agent?.close();

    return (closing = (async () => {
      await initialization.catch(() => {});
      await cleanup;
      // A failed cleanup must not hand live state to a second agent.
      await releaseRuntime?.();
      await releaseState?.();
      for (const signal of signals) {
        process.off(signal, stop);
      }
    })());
  };

  const stop = () => {
    void close().catch((error: unknown) => {
      console.error(inspect(error, { depth: null, maxArrayLength: null }));
      process.exitCode = 1;
    });
  };

  for (const signal of signals) {
    process.on(signal, stop);
  }

  const initialization = (async () => {
    const { Agent } = await import("./agent.js");
    const config = await cliConfig();

    if (stopping) {
      return;
    }

    if (process.platform === "win32") {
      await checkWindowsShell(config.shell);
      if (stopping) {
        return;
      }
    }

    await privateDirectory(config.dataDir);
    if (stopping) {
      return;
    }

    releaseState = await lockAgentState(config.dataDir, { runDir: config.runDir });
    if (stopping) {
      return;
    }

    await privateDirectory(config.runDir);
    if (stopping) {
      return;
    }

    releaseRuntime = await lockAgentRuntime(config.runDir);
    if (stopping) {
      return;
    }

    const identity = await readIdentity(config);

    if (stopping) {
      return;
    }

    await checkTerminalRuntime(config.runDir);
    if (stopping) {
      return;
    }

    agent = new Agent(config, identity);
    await agent.start();
    if (!stopping) {
      console.log(`Agent ${identity.deviceId} connecting to ${identity.server}`);
    }
  })();

  try {
    await initialization;
    if (stopping) {
      await close();
    }
  } catch (error) {
    try {
      await close();
    } catch (closeError) {
      throw new AggregateError([error, closeError], "Agent startup and cleanup failed", {
        cause: closeError,
      });
    }

    throw error;
  }
}

async function main(): Promise<void | boolean> {
  const args = process.argv.slice(2);
  const command = args[0];

  if (command === "bind") {
    const { bindCli } = await import("./cli/bind.js");

    await bindCli(args.slice(1));

    return;
  }

  if (command === "schedule") {
    const { scheduleCli } = await import("./cli/tasks.js");

    await scheduleCli(args.slice(1));

    return;
  }

  if (command === "install" || command === "upgrade" || command === "uninstall") {
    const { installCli } = await import("./install/commands.js");

    await installCli(command, args.slice(1));

    return;
  }

  const plan = parse(args, "local");

  if (plan.command === "help") {
    return process.stdout.write(help(plan.requestedCommand, "local"));
  }

  if (plan.command === "version") {
    return process.stdout.write(appVersion + "\n");
  }

  if (plan.command === "guide") {
    return process.stdout.write(guide({ json: plan.json }));
  }

  if (plan.route === "terminal" || plan.route === "metadata" || plan.route === "workspace") {
    const { terminalCli } = await import("./cli/terminal.js");

    return terminalCli(agentConfig, plan);
  }

  if (plan.command === "check") {
    return writeResult(await checkPrerequisites(await cliConfig()), "Setup checks passed.", {
      json: plan.json,
    });
  }

  if (plan.command === "run") {
    try {
      await runAgent();
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;

      const failure =
        !(error instanceof AppError) && error instanceof Error && typeof code === "string"
          ? new AppError("io_error", error.message, { code })
          : error;

      reportFailure(failure, {});
    }

    return;
  }

  if (plan.command === "doctor") {
    const { doctorCli } = await import("./cli/doctor.js");

    return doctorCli({ json: plan.json });
  }

  throw new AppError("invalid_argument", "Unknown command. Use --help.");
}

main().catch((error: unknown) => {
  if (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    error.code.startsWith("ERR_PARSE_ARGS_")
  ) {
    error = new CliInputError("invalid_argument", error.message);
  }

  reportFailure(error, {
    json: jsonRequested(process.argv.slice(2)),
  });
});
