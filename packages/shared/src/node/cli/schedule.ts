import type { CommandHelp } from "./options.js";
import { commandLine } from "./verification.js";
import { randomUUID } from "node:crypto";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import {
  AppError,
  taskOutputReadBytes,
  type RpcMethod,
  type RpcResult,
  type ScheduledTaskInput,
  type TaskSchedule,
} from "../../protocol/index.js";

export type ScheduleMethod = Extract<RpcMethod, `tasks.${string}` | `runs.${string}`>;

const scheduleDefinitions = {
  list: {
    syntax: "list [--offset N]",
    options: { offset: { type: "string" } },
  },
  show: {
    syntax: "show TASK_ID",
    options: {},
  },
  preview: {
    syntax: "preview (--cron EXPR | --at ISO_DATE) [--timezone IANA_ZONE]",
    options: { cron: { type: "string" }, at: { type: "string" }, timezone: { type: "string" } },
  },
  create: {
    syntax:
      "create --name NAME --command COMMAND (--cron EXPR | --at ISO_DATE) [--cwd PATH] [--timezone IANA_ZONE] [--task-id ID]",
    options: {
      name: { type: "string" },
      command: { type: "string" },
      cron: { type: "string" },
      at: { type: "string" },
      cwd: { type: "string" },
      timezone: { type: "string" },
      "task-id": { type: "string" },
    },
  },
  update: {
    syntax:
      "update TASK_ID [--name NAME] [--command COMMAND] [--cron EXPR | --at ISO_DATE] [--cwd PATH] [--timezone IANA_ZONE] [--expected-revision N]",
    options: {
      name: { type: "string" },
      command: { type: "string" },
      cron: { type: "string" },
      at: { type: "string" },
      cwd: { type: "string" },
      timezone: { type: "string" },
      "expected-revision": { type: "string" },
    },
  },
  run: {
    syntax: "run TASK_ID [--run-id ID]",
    options: { "run-id": { type: "string" } },
  },
  pause: {
    syntax: "pause TASK_ID",
    options: {},
  },
  resume: {
    syntax: "resume TASK_ID",
    options: {},
  },
  delete: {
    syntax: "delete TASK_ID [--yes]",
    options: { yes: { type: "boolean" } },
  },
  runs: {
    syntax: "runs TASK_ID [--offset N]",
    options: { offset: { type: "string" } },
  },
  status: {
    syntax: "status RUN_ID",
    options: {},
  },
  stop: {
    syntax: "stop RUN_ID",
    options: {},
  },
  output: {
    syntax: "output RUN_ID [--stream stdout|stderr] [--offset N] [--limit BYTES]",
    options: { stream: { type: "string" }, offset: { type: "string" }, limit: { type: "string" } },
  },
} as const satisfies Record<string, { syntax: string; options: ParseArgsOptionsConfig }>;

export const scheduleCommands: Readonly<Record<string, CommandHelp>> = Object.fromEntries(
  Object.entries(scheduleDefinitions).map(([name, definition]) => [
    `schedule ${name}`,
    {
      transports: ["local"],
      description: definition.syntax,
      syntax: definition.syntax,
      details: "",
    } satisfies CommandHelp,
  ]),
);
export function scheduleHelp(command?: string): string {
  const definition = Object.entries(scheduleDefinitions).find(([name]) => name === command)?.[1];

  if (command && !["--help", "-h"].includes(command) && !definition) {
    throw new AppError("invalid_argument", `Unknown command: schedule ${command}. Use --help.`);
  }

  const lines = definition
    ? [definition.syntax]
    : Object.values(scheduleDefinitions).map((entry) => entry.syntax);

  return `Scheduled Tasks - kiteline-agent schedule

${lines.map((line) => "  kiteline-agent schedule " + line + " [--json]").join("\n")}

All commands support --help and --json. Help works without a running or configured agent.
These commands need a bound, running agent. Use the same OS user and run directory.
No schedule command starts the agent.
Copy IDs from results. Custom --task-id and --run-id values must be unique even
when case is ignored. Use 1 to 128 ASCII letters, digits, underscores or hyphens.

--cron uses five numeric fields (minute hour day month weekday). If both day
and weekday are restricted, either can match. --timezone sets the cron timezone.
It defaults to the device timezone at creation and does not set the command's TZ.
--at requires a future ISO timestamp with seconds and Z or an explicit UTC offset.
Missed occurrences are skipped.
The default cwd is the agent user's HOME. --cwd must be an existing absolute directory.
The configured shell runs non-interactively with stdin closed, inheriting the agent's
environment, credentials and PATH. The command receives KITELINE_TASK_ID and
KITELINE_TASK_REVISION from the accepted task.
Linux/macOS use SHELL -c COMMAND. Windows uses PowerShell with
-NoProfile -NonInteractive -Command COMMAND.
There is no PTY, interactive approval, automatic retry or default runtime limit.

create stores an active task. update changes only supplied fields, preserving running
commands. It reads the current revision unless --expected-revision is supplied.
On conflict, read and review the task again before updating.
run returns on acceptance. It reports busy if this task is running or the device
is at capacity. Runs continue if you close the CLI or browser or stop the server.
pause suspends the schedule but allows manual runs. stop ends one run.
Linux/macOS send TERM to the process group, then KILL if it has not stopped.
Windows terminates the Job immediately. Poll status until it ends.
Keep commands in the foreground. Stopping the agent ends all device terminals and
running tasks. Saved definitions and results remain. Stop the agent before upgrading
and wait for other commands using the installation to exit.
Interrupted runs become unknown on restart. They free their slots and the next
schedule runs normally. The previous command might still be running. Paused tasks
stay paused. Inspect the results before starting another run by hand.
delete removes a task and retained results. Stop active runs first. Files created by
the command remain. Use --yes without an interactive terminal.

preview returns timezone and nextRunAts (UTC). Pass the id from create to show
to check the saved schedule, timezone, state and nextRunAt.
list and runs return items, offset and total. Use --offset for more.
Pass the id from run to status. Check state and any exitCode or signal.
output reads UTF-8 text from stdout (default) or stderr. --limit accepts 4 to
${taskOutputReadBytes} bytes. Follow nextOffset in bytes. If truncated, only a prefix was kept.
A missing record may have expired even if the command ran.

--json writes {outcome,result} or {outcome,error,result?} to stdout. On failure,
look for error.code, error.details and any retained result.taskId or result.runId.
Prompts go to stderr. Errors stay in JSON. Exit 0 means success or acceptance,
1 failure or partial result, 2 usage or configuration error, 3 unconfirmed outcome.
Even if run or status exits 0, check for state=succeeded to confirm command success.
For partial or unknown outcomes, execute the printed verification command before
deciding to repeat. Never automatically replay a mutation.

Linux/macOS examples (replace the date with a future date):
  kiteline-agent schedule create --name 'Daily review' --cron '0 9 * * *' --timezone Asia/Shanghai --cwd '/srv/My Project' --command './daily-review.sh' --json
  kiteline-agent schedule create --name 'One check' --at '2027-01-05T09:00:00+08:00' --command 'printf ready' --json
`;
}

function scheduleOption(
  cron: string | undefined,
  at: string | undefined,
): TaskSchedule | undefined {
  if (cron !== undefined && at !== undefined) {
    throw new Error("Choose --cron or --at, not both");
  }

  if (cron !== undefined) {
    return { kind: "cron", expression: cron };
  }

  if (at !== undefined) {
    return { kind: "once", at };
  }

  return undefined;
}

function numberOption(
  value: string | undefined,
  key: string,
  fallback?: number,
): number | undefined {
  if (value === undefined) {
    return fallback;
  }

  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`--${key} must be a non-negative integer`);
  }

  return Number(value);
}

// These are raw CLI arguments; the agent owns RPC parameter validation.
export type ScheduleRequest = <M extends ScheduleMethod>(
  method: M,
  params?: Record<string, unknown>,
) => Promise<RpcResult<M>>;

export type SchedulePlan = {
  taskId?: string;
  runId?: string;
  confirmId?: string;
  verification: string;
  execute: (request: ScheduleRequest) => Promise<RpcResult<ScheduleMethod>>;
};

export function parseSchedulePlan(args: string[]): SchedulePlan {
  const name = args[0];

  const parse = <T extends ParseArgsOptionsConfig>(
    definition: { syntax: string; options: T },
    positionalCount: number,
  ) => {
    const parsed = parseArgs({
      args: args.slice(1),
      options: { ...definition.options, json: { type: "boolean" } },
      allowPositionals: true,
      strict: true,
    });

    if (parsed.positionals.length !== positionalCount) {
      throw new Error(`Usage: kiteline-agent schedule ${definition.syntax}`);
    }

    return parsed;
  };

  switch (name) {
    case "list": {
      const { values } = parse(scheduleDefinitions.list, 0);
      const offset = numberOption(values.offset, "offset", 0);

      return {
        verification: commandLine("local", ["schedule", "list"]),
        execute: (request) => request("tasks.list", { offset }),
      };
    }

    case "show": {
      const { positionals } = parse(scheduleDefinitions.show, 1);
      const taskId = positionals[0]!;

      return {
        taskId,
        verification: commandLine("local", ["schedule", "show", taskId]),
        execute: (request) => request("tasks.get", { taskId }),
      };
    }

    case "preview": {
      const { values } = parse(scheduleDefinitions.preview, 0);
      const schedule = scheduleOption(values.cron, values.at);

      if (!schedule) {
        throw new Error("--cron or --at is required");
      }

      return {
        verification: commandLine("local", ["schedule", "list"]),
        execute: (request) => request("tasks.preview", { schedule, timezone: values.timezone }),
      };
    }

    case "create": {
      const { values } = parse(scheduleDefinitions.create, 0);
      const schedule = scheduleOption(values.cron, values.at);

      if (!schedule) {
        throw new Error("--cron or --at is required");
      }

      if (!values.name || !values.command) {
        throw new Error("--name and --command are required");
      }

      const input: ScheduledTaskInput = {
        name: values.name,
        command: values.command,
        cwd: values.cwd,
        timezone: values.timezone,
        schedule,
      };

      const taskId = values["task-id"] ?? randomUUID();

      return {
        taskId,
        verification: commandLine("local", ["schedule", "show", taskId]),
        execute: (request) => request("tasks.create", { taskId, input }),
      };
    }

    case "update": {
      const { values, positionals } = parse(scheduleDefinitions.update, 1);

      const changes: Partial<ScheduledTaskInput> = {
        name: values.name,
        command: values.command,
        cwd: values.cwd,
        timezone: values.timezone,
        schedule: scheduleOption(values.cron, values.at),
      };

      if (Object.values(changes).every((value) => value === undefined)) {
        throw new Error("Provide at least one field to update");
      }

      const revision = numberOption(values["expected-revision"], "expected-revision");
      const taskId = positionals[0]!;

      return {
        taskId,
        verification: commandLine("local", ["schedule", "show", taskId]),
        execute: async (request) => {
          const expectedRevision = revision ?? (await request("tasks.get", { taskId })).revision;

          return request("tasks.update", { taskId, expectedRevision, changes });
        },
      };
    }

    case "run": {
      const { values, positionals } = parse(scheduleDefinitions.run, 1);
      const taskId = positionals[0]!;
      const runId = values["run-id"] ?? randomUUID();

      return {
        taskId,
        runId,
        verification: commandLine("local", ["schedule", "status", runId]),
        execute: (request) => request("tasks.run", { taskId, runId }),
      };
    }

    case "pause": {
      const { positionals } = parse(scheduleDefinitions.pause, 1);
      const taskId = positionals[0]!;

      return {
        taskId,
        verification: commandLine("local", ["schedule", "show", taskId]),
        execute: (request) => request("tasks.pause", { taskId }),
      };
    }

    case "resume": {
      const { positionals } = parse(scheduleDefinitions.resume, 1);
      const taskId = positionals[0]!;

      return {
        taskId,
        verification: commandLine("local", ["schedule", "show", taskId]),
        execute: (request) => request("tasks.resume", { taskId }),
      };
    }

    case "delete": {
      const { values, positionals } = parse(scheduleDefinitions.delete, 1);
      const taskId = positionals[0]!;

      return {
        taskId,
        verification: commandLine("local", ["schedule", "show", taskId]),
        confirmId: values.yes ? undefined : taskId,
        execute: (request) => request("tasks.delete", { taskId }),
      };
    }

    case "runs": {
      const { values, positionals } = parse(scheduleDefinitions.runs, 1);
      const offset = numberOption(values.offset, "offset", 0);
      const taskId = positionals[0]!;

      return {
        taskId,
        verification: commandLine("local", ["schedule", "show", taskId]),
        execute: (request) => request("runs.list", { taskId, offset }),
      };
    }

    case "status": {
      const { positionals } = parse(scheduleDefinitions.status, 1);
      const runId = positionals[0]!;

      return {
        runId,
        verification: commandLine("local", ["schedule", "status", runId]),
        execute: (request) => request("runs.get", { runId }),
      };
    }

    case "stop": {
      const { positionals } = parse(scheduleDefinitions.stop, 1);
      const runId = positionals[0]!;

      return {
        runId,
        verification: commandLine("local", ["schedule", "status", runId]),
        execute: (request) => request("runs.stop", { runId }),
      };
    }

    case "output": {
      const { values, positionals } = parse(scheduleDefinitions.output, 1);
      const offset = numberOption(values.offset, "offset", 0);
      const limit = numberOption(values.limit, "limit");
      const runId = positionals[0]!;

      return {
        runId,
        verification: commandLine("local", ["schedule", "status", runId]),
        execute: (request) =>
          request("runs.output", { runId, stream: values.stream ?? "stdout", offset, limit }),
      };
    }

    default:
      throw new Error("Unknown schedule subcommand; use kiteline-agent schedule --help");
  }
}
