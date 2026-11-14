import { parseArgs } from "node:util";
import {
  AppError,
  asError,
  optionalString,
  string,
  type Session,
  type Workspace,
} from "@kiteline/shared/protocol";
// Release packages keep agent and cli as siblings; see scripts/package.mjs.
import { help, parse } from "../../../cli/dist/options.js";
import {
  observeTerminalCommand,
  type TerminalObserverRpc,
} from "../../../cli/dist/terminal-observe.js";
import type { AgentConfig } from "../config.js";
import { localRequest } from "../local.js";

const terminalUsage = "terminal list/new/end/snapshot/send/wait";

export class TerminalUsageError extends AppError {
  constructor(error: unknown) {
    const detail = asError(error);
    super("invalid_argument", detail.message, detail.details);
  }
}

function parseUsage<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw new TerminalUsageError(error);
  }
}

function parseLocalCommand(args: string[]) {
  if (args[0] === "workspace") {
    if (
      (args.length === 2 && args[1] === "--help") ||
      (args.length === 3 && args[1] === "list" && args[2] === "--help")
    )
      return { command: "help" as const, text: help("", "local") };
    if (args[1] !== "list")
      throw new Error(`Usage: kiteline-agent workspace list | ${terminalUsage}`);
    parseArgs({ args: args.slice(2) });
    return { command: "workspace list" as const };
  }
  if (args.includes("--help")) {
    const plan = parse(args);
    if (plan.command === "help")
      return { command: "help" as const, text: help(plan.requestedCommand, "local") };
  }
  switch (args[1]) {
    case "list": {
      const { values } = parseArgs({
        args: args.slice(2),
        options: { workspace: { type: "string" } },
      });
      return {
        command: "terminal list" as const,
        workspaceId: optionalString(values.workspace, "workspace"),
      };
    }
    case "new": {
      const { values } = parseArgs({
        args: args.slice(2),
        options: {
          workspace: { type: "string" },
          shortcut: { type: "string" },
        },
      });
      const workspaceId = string(
        values.workspace ?? process.env.KITELINE_WORKSPACE_ID,
        "workspace",
      );
      const shortcutId = optionalString(values.shortcut, "shortcut");
      return {
        command: "terminal new" as const,
        workspaceId,
        shortcutId,
      };
    }
    case "end": {
      const { positionals } = parseArgs({ args: args.slice(2), allowPositionals: true });
      if (positionals.length !== 1)
        throw new Error("Usage: kiteline-agent terminal end SESSION_ID");
      return {
        command: "terminal end" as const,
        sessionId: string(positionals[0], "session id"),
      };
    }
    case "snapshot":
    case "send":
    case "wait": {
      const plan = parse(args);
      if (
        plan.command !== "terminal snapshot" &&
        plan.command !== "terminal send" &&
        plan.command !== "terminal wait"
      )
        throw new Error(`Usage: kiteline-agent ${terminalUsage}`);
      if (plan.target.device !== undefined)
        throw new AppError("invalid_argument", "Local terminal commands do not accept --device");
      const workspaceId = plan.target.workspace ?? process.env.KITELINE_WORKSPACE_ID;
      if (workspaceId === undefined)
        throw new AppError(
          "invalid_argument",
          "A workspace is required. Use --workspace or KITELINE_WORKSPACE_ID.",
        );
      if (plan.command === "terminal send" && plan.target.session === undefined)
        throw new AppError("invalid_argument", "Send requires an explicit --session.");
      const sessionId = plan.target.session ?? process.env.KITELINE_SESSION_ID;
      if (sessionId === undefined)
        throw new AppError(
          "invalid_argument",
          "A session is required. Use --session or KITELINE_SESSION_ID.",
        );
      const target = {
        workspaceId: string(workspaceId, "workspace"),
        sessionId: string(sessionId, "session"),
      };
      return { command: "observation" as const, observation: plan, target };
    }
    default:
      throw new Error(`Usage: kiteline-agent ${terminalUsage}`);
  }
}

export async function terminalCli(loadConfig: () => Promise<AgentConfig>, args: string[]) {
  const plan = parseUsage(() => parseLocalCommand(args));
  if (plan.command === "help") {
    process.stdout.write(plan.text);
    return;
  }
  const config = await loadConfig();
  switch (plan.command) {
    case "workspace list": {
      const result = await localRequest<{ workspaces: Workspace[] }>(config, "workspaces.list");
      for (const item of result.workspaces) console.log(`${item.id}\t${item.name}\t${item.path}`);
      return;
    }
    case "terminal list": {
      const reply = await localRequest<{ sessions: Session[] }>(config, "sessions.list", {
        workspaceId: plan.workspaceId,
      });
      for (const item of reply.sessions)
        console.log(`${item.id}\t${item.workspaceId}\t${item.state}\t${item.name}`);
      return;
    }
    case "terminal new": {
      const session = await localRequest<Session>(config, "sessions.create", {
        workspaceId: plan.workspaceId,
        shortcutId: plan.shortcutId,
      });
      console.log(session.id);
      return;
    }
    case "terminal end":
      await localRequest(config, "sessions.end", { sessionId: plan.sessionId });
      return;
    case "observation": {
      const rpc: TerminalObserverRpc = {
        snapshot: (params) => localRequest(config, "sessions.snapshot", { ...params }),
        send: (params) => localRequest(config, "sessions.send", { ...params }),
        wait: (params) => localRequest(config, "sessions.wait", { ...params }),
      };
      return observeTerminalCommand(plan.observation, plan.target, rpc);
    }
  }
}
