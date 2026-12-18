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
  acknowledge: {
    syntax: "acknowledge TASK_ID --run-id RUN_ID",
    options: { "run-id": { type: "string" } },
  },
  delete: {
    syntax: "delete TASK_ID [--yes] [--acknowledge-run RUN_ID]",
    options: { yes: { type: "boolean" }, "acknowledge-run": { type: "string" } },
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
Management requires the bound agent running under the same OS user. No command starts
the agent. IDs are stable opaque strings; copy them from results.

Schedules: --cron is numeric five-field cron (minute hour day month weekday), with
OR semantics for day and weekday. --at is a future ISO timestamp with Z or an explicit
offset. Missed occurrences are skipped, not replayed. The default saved timezone is
the device timezone; it does not follow your browser or override the command's TZ.
The default cwd is the agent user's HOME. --cwd must be an existing absolute directory.
The configured Shell runs non-interactively with stdin closed, inheriting the agent's
environment, credentials and PATH (not this CLI's environment or cwd).
Linux/macOS use SHELL -c COMMAND. Windows uses PowerShell with
-NoProfile -NonInteractive -Command COMMAND.
There is no PTY, interactive approval, automatic retry or default runtime limit.

create stores an active task. update changes only supplied fields, preserving running
commands. It reads the current revision unless --expected-revision is supplied;
a conflict means read again and review before updating.
run returns after acceptance, not completion. Same-task overlap and device capacity
return busy. Closing this CLI, the browser or relay does not stop accepted commands.
pause prevents future schedules but allows manual run. stop stops only that run.
Linux/macOS send TERM to the process group, then KILL if it has not stopped.
Windows terminates the Job immediately. Poll status until it ends.
Keep commands in the foreground. Normal agent stop stops in-flight runs;
saved definitions and results remain. Stop the agent before upgrading;
upgrades refuse an installation still in use.
After an abnormal restart, unknown runs require review: reviewRunId blocks both
automatic and manual runs. acknowledge --run-id confirms the displayed ID and keeps
the task paused. Then use ordinary resume to enable its schedule.
delete removes a task and retained results, not files created by its command. Stop
active runs first; unresolved unknown runs also require --acknowledge-run. --yes
is required without an interactive terminal.

Results: list and runs return bounded pages with offset/total; use --offset for more.
status includes the command's exitCode/signal. output --limit accepts 4 to ${taskOutputReadBytes} bytes.
It reads bounded UTF-8 text from
stdout or stderr; offset/nextOffset are bytes. Follow nextOffset to read further.
Output and records have finite retention: truncated means a retained prefix only.
A missing record may have been cleaned; it does not prove a command never ran.

JSON: one stdout object {outcome,result} or {outcome,error,result?}. Retained taskId/runId
are inside result. Prompts go to stderr; JSON errors are not duplicated there. Errors preserve code/details/outcome. Exit codes: 0 management success
or accepted, 1 confirmed management failure, 2 usage error, 3 unconfirmed outcome.
Neither run exit 0 nor status exit 0 means the command succeeded; inspect its state.
For partial or unknown outcomes, execute the printed verification command before
deciding to repeat. Never automatically replay a mutation.

Examples (create examples below use Linux/macOS syntax):
  kiteline-agent schedule preview --cron '0 9 * * 1-5' --timezone Asia/Shanghai --json
  kiteline-agent schedule create --name 'Daily review' --cron '0 9 * * 1-5' --timezone Asia/Shanghai --cwd '/srv/My Project' --command './daily-review.sh' --json
  kiteline-agent schedule create --name 'One check' --at '2027-01-05T09:00:00+08:00' --command 'printf ready' --json
  kiteline-agent schedule list --json
  kiteline-agent schedule show TASK_ID --json
  kiteline-agent schedule update TASK_ID --name 'Review' --expected-revision 1 --json
  kiteline-agent schedule run TASK_ID --run-id MY_RUN_ID --json
  kiteline-agent schedule status MY_RUN_ID --json
  kiteline-agent schedule output MY_RUN_ID --stream stdout --offset 0 --json
  kiteline-agent schedule runs TASK_ID --json
  kiteline-agent schedule pause TASK_ID --json
  kiteline-agent schedule stop MY_RUN_ID --json
  kiteline-agent schedule acknowledge TASK_ID --run-id UNKNOWN_RUN_ID --json
  kiteline-agent schedule resume TASK_ID --json
  kiteline-agent schedule delete TASK_ID --yes --acknowledge-run UNKNOWN_RUN_ID --json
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

    case "acknowledge": {
      const { values, positionals } = parse(scheduleDefinitions.acknowledge, 1);
      const runId = values["run-id"];

      if (!runId) {
        throw new Error("--run-id is required");
      }

      const taskId = positionals[0]!;

      return {
        taskId,
        runId,
        verification: commandLine("local", ["schedule", "show", taskId]),
        execute: (request) => request("tasks.acknowledge", { taskId, runId }),
      };
    }

    case "delete": {
      const { values, positionals } = parse(scheduleDefinitions.delete, 1);
      const taskId = positionals[0]!;

      return {
        taskId,
        verification: commandLine("local", ["schedule", "show", taskId]),
        confirmId: values.yes ? undefined : taskId,
        execute: (request) =>
          request("tasks.delete", { taskId, acknowledgeRunId: values["acknowledge-run"] }),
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
