import {
  AppError,
  integer,
  record,
  string,
  taskRunActive,
  taskValues,
  type ScheduledTask,
  type TaskRun,
  type TaskSchedule,
} from "@kiteline/shared/protocol";
import { checkFileId, checkTaskFields, checkTaskRevision } from "./schedule.js";

export interface TaskRecord {
  task: ScheduledTask;
  lastScheduledAt?: string;
  runs: TaskRun[];
}

const maxWindowsDword = 0xffffffff;

function taskValue<Field extends keyof typeof taskValues>(
  field: Field,
  value: unknown,
): (typeof taskValues)[Field][number] {
  const choices: readonly (typeof taskValues)[Field][number][] = taskValues[field];
  const selected = choices.find((choice) => choice === value);

  if (selected === undefined) {
    throw new AppError("invalid_argument", `Invalid ${field}`);
  }

  return selected;
}

function timestamp(value: unknown, field: string): string {
  const text = string(value, field);
  const instant = Date.parse(text);

  if (!Number.isFinite(instant) || new Date(instant).toISOString() !== text) {
    throw new AppError("invalid_argument", `Invalid ${field}`);
  }

  return text;
}

function optionalTimestamp(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : timestamp(value, field);
}

function displayText(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new AppError("invalid_argument", `Invalid ${field}`);
  }

  return value;
}

// Retained parameters are for display even if the schedule or directory is no longer usable.
function historicalParameters(value: unknown): TaskRun["parameters"] {
  const input = record(value);
  const plan = record(input.schedule);
  let schedule: TaskSchedule;

  if (plan.kind === "cron") {
    schedule = { kind: "cron", expression: displayText(plan.expression, "cron expression") };
  } else if (plan.kind === "once") {
    schedule = { kind: "once", at: displayText(plan.at, "at") };
  } else {
    throw new AppError("invalid_argument", "Unknown historical schedule kind");
  }

  return {
    name: displayText(input.name, "name"),
    command: displayText(input.command, "command"),
    cwd: displayText(input.cwd, "cwd"),
    timezone: displayText(input.timezone, "timezone"),
    schedule,
    taskRevision: checkTaskRevision(input.taskRevision, "taskRevision"),
  };
}

function storedRun(value: unknown, taskId: string): TaskRun {
  const run = record(value);
  const id = checkFileId(run.id, "runId");

  if (run.taskId !== taskId) {
    throw new AppError("invalid_argument", `Run ${id} has the wrong taskId`);
  }

  const state = taskValue("runState", run.state);
  const trigger = taskValue("trigger", run.trigger);

  const hasEnded = !taskRunActive(state);
  const hasEndTime = run.endedAt !== undefined;

  if (hasEnded !== hasEndTime) {
    throw new AppError("invalid_argument", `Run ${id} has inconsistent state and endedAt`);
  }

  if ((trigger === "scheduled") !== (run.scheduledAt !== undefined)) {
    throw new AppError("invalid_argument", `Run ${id} has inconsistent trigger and scheduledAt`);
  }

  const output = record(run.output);

  if (typeof output.truncated !== "boolean") {
    throw new AppError("invalid_argument", `Invalid truncation flag for run ${id}`);
  }

  return {
    id,
    taskId,
    state,
    trigger,
    acceptedAt: timestamp(run.acceptedAt, "acceptedAt"),
    scheduledAt: optionalTimestamp(run.scheduledAt, "scheduledAt"),
    startedAt: optionalTimestamp(run.startedAt, "startedAt"),
    endedAt: optionalTimestamp(run.endedAt, "endedAt"),
    parameters: historicalParameters(run.parameters),
    pid: run.pid === undefined ? undefined : integer(run.pid, "pid", 1, maxWindowsDword),
    exitCode:
      run.exitCode == null ? run.exitCode : integer(run.exitCode, "exitCode", 0, maxWindowsDword),
    signal: run.signal == null ? run.signal : string(run.signal, "signal"),
    reasonCode: run.reasonCode === undefined ? undefined : taskValue("reasonCode", run.reasonCode),
    diagnostic:
      run.diagnostic === undefined ? undefined : displayText(run.diagnostic, "run diagnostic"),
    output: {
      stdoutBytes: integer(output.stdoutBytes, "stdoutBytes", 0, Number.MAX_SAFE_INTEGER),
      stderrBytes: integer(output.stderrBytes, "stderrBytes", 0, Number.MAX_SAFE_INTEGER),
      truncated: output.truncated,
      error: output.error === undefined ? undefined : displayText(output.error, "output error"),
    },
  };
}

export function taskRecord(value: unknown, filename: string): TaskRecord {
  const input = record(value);
  const task = record(input.task);
  const id = checkFileId(task.id);

  if (filename !== `${id}.json`) {
    throw new AppError("invalid_argument", `Expected task file name ${id}.json`);
  }

  if (!Array.isArray(input.runs)) {
    throw new AppError("invalid_argument", "Invalid scheduled task runs");
  }

  const fields = checkTaskFields(task);
  const state = taskValue("state", task.state);
  const runs = input.runs.map((run) => storedRun(run, id));

  if (fields.schedule.kind === "cron" && task.onceStatus !== undefined) {
    throw new AppError("invalid_argument", "Cron task has a one-time status");
  }

  // Older agents paused the task while awaiting review. Keep the pause and retire the gate.
  const reviewRunId =
    task.reviewRunId === undefined ? undefined : checkFileId(task.reviewRunId, "reviewRunId");

  if (reviewRunId !== undefined) {
    const pending = runs.find((run) => run.id === reviewRunId);

    if (state !== "paused" || pending?.state !== "unknown") {
      throw new AppError("invalid_argument", "Invalid pending review");
    }
  }

  const active = runs.filter((run) => taskRunActive(run.state));
  const activeLimit = reviewRunId === undefined ? 1 : 0;

  if (active.length > activeLimit) {
    throw new AppError("invalid_argument", "Multiple unfinished runs belong to one task");
  }

  return {
    task: {
      ...fields,
      id,
      revision: checkTaskRevision(task.revision),
      state,
      nextRunAt: null,
      onceStatus:
        fields.schedule.kind === "once" ? taskValue("onceStatus", task.onceStatus) : undefined,
    },
    lastScheduledAt: optionalTimestamp(input.lastScheduledAt, "lastScheduledAt"),
    runs,
  };
}
