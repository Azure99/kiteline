import { powershellQuote, shellQuote } from "../../template.js";
import { cliEntries, type CommandPlan, type Transport, type WaitParameters } from "./options.js";

export interface SelectedTarget {
  deviceId?: string;
  workspaceId?: string;
  sessionId?: string;
}
export interface Verification {
  verification: string;
  verificationNote?: string;
}

type CommandOptions = Record<string, string | boolean | undefined>;

function targetOptions(target: SelectedTarget): CommandOptions {
  return { device: target.deviceId, workspace: target.workspaceId, session: target.sessionId };
}

export function commandLine(
  entry: Transport,
  words: string[],
  options: CommandOptions = {},
): string {
  const launcher = cliEntries[entry].launcher;
  const windows = process.platform === "win32";
  const quote = windows ? powershellQuote : shellQuote;
  const args: string[] = [];
  const positionalStart = words.findIndex((word) => word.startsWith("-"));

  args.push(...(positionalStart === -1 ? words : words.slice(0, positionalStart)));
  for (const [name, value] of Object.entries(options)) {
    if (value === undefined || value === false) {
      continue;
    }

    if (value === true) {
      args.push(`--${name}`);
    } else if (value.startsWith("-")) {
      args.push(`--${name}=${value}`);
    } else {
      args.push(`--${name}`, value);
    }
  }

  if (positionalStart !== -1) {
    args.push("--", ...words.slice(positionalStart));
  }

  return [
    windows ? `${launcher}.ps1` : launcher,
    ...args.map((arg) => {
      if (windows && arg === "--") {
        return quote(arg);
      }

      if (/^[A-Za-z0-9_./:=-]+$/.test(arg)) {
        return arg;
      }

      return quote(arg);
    }),
  ].join(" ");
}

export function waitContinuation(
  entry: Transport,
  target: SelectedTarget,
  params: WaitParameters,
  { json }: { json?: boolean },
): string {
  const options = targetOptions(target);

  if (params.mode === "quiet") {
    options.mode = "quiet";
    if (params.quietMs !== undefined) {
      options["quiet-ms"] = String(params.quietMs);
    }
  } else if (params.mode === "change") {
    options.mode = "change";
    options.after = `${params.after.epoch}:${params.after.seq}`;
  } else if (params.mode === "state") {
    options.state = params.states.join(",");
    if (params.after) {
      options.after = `${params.after.epoch}:${params.after.seq}`;
    }
  } else if (params.mode === "contains") {
    options.contains = params.contains;
  }

  if (params.timeoutMs !== undefined) {
    options["timeout-ms"] = String(params.timeoutMs);
  }

  if (params.tail !== undefined) {
    options.tail = String(params.tail);
  }

  options.attrs = params.attrs;
  options.json = json;

  return commandLine(entry, ["terminal", "wait"], options);
}

export function commandVerification(
  entry: Transport,
  plan: CommandPlan,
  target: SelectedTarget = {},
): Verification {
  let args: string[];
  let options: CommandOptions = {};
  let verificationNote: string | undefined;

  if (plan.command === "auth logout") {
    args = ["auth", "status"];
  } else if (plan.command === "files upload") {
    args = ["web", "url"];

    options = {
      ...targetOptions({ deviceId: target.deviceId, workspaceId: target.workspaceId }),
      path: plan.path,
    };

    verificationNote =
      "Open the returned URL and inspect the actual file before repeating the upload.";
  } else if ("route" in plan && plan.route === "workspace") {
    args = ["workspace", "list"];
    options = targetOptions({ deviceId: target.deviceId });
  } else if (target.sessionId) {
    if (plan.command === "terminal create" && plan.wait) {
      const wait: WaitParameters = { mode: "exit", ...plan.observation };

      return { verification: waitContinuation(entry, target, wait, { json: true }) };
    }

    args = ["terminal", "snapshot"];
    options = targetOptions(target);
  } else if (
    target.workspaceId ||
    plan.command === "terminal list" ||
    plan.command === "terminal create"
  ) {
    args = ["terminal", "list"];
    options = targetOptions(target);
  } else {
    args = ["targets"];
  }

  return { verification: commandLine(entry, args, { ...options, json: true }), verificationNote };
}
