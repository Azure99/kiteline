import { createInterface } from "node:readline/promises";
import { AppError, OperationError, asError } from "@kiteline/shared/protocol";
import {
  parseSchedulePlan,
  scheduleHelp,
  reportFailure,
  jsonRequested,
  optionRequested,
  writeResult,
  CliInputError,
  type SchedulePlan,
  type ScheduleRequest,
} from "@kiteline/shared/node/cli";
import { agentConfig, type AgentConfig } from "../config.js";
import { localRequest } from "../local.js";

async function confirmDeletion(taskId: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    throw new Error("Use --yes to confirm deletion without a terminal");
  }

  const reader = createInterface({ input: process.stdin, output: process.stderr });

  try {
    const answer = await reader.question(`Delete task ${taskId} and its retained results? [y/N] `);

    return answer.toLowerCase() === "y";
  } finally {
    reader.close();
  }
}

export async function scheduleCli(args: string[]): Promise<void> {
  if (!args.length || optionRequested(args, "--help", "-h")) {
    try {
      console.log(scheduleHelp(args[0]));
    } catch (error) {
      reportFailure(CliInputError.from(error), { json: jsonRequested(args) });
    }

    return;
  }

  const json = jsonRequested(args);
  let plan: SchedulePlan;

  try {
    plan = parseSchedulePlan(args);
  } catch (error) {
    reportFailure(new CliInputError("invalid_argument", asError(error).message), {
      json: json,
    });

    return;
  }

  if (plan.confirmId !== undefined) {
    let confirmed: boolean;

    try {
      confirmed = await confirmDeletion(plan.confirmId);
    } catch (error) {
      reportFailure(new CliInputError("invalid_argument", asError(error).message), {
        json: json,
      });

      return;
    }

    if (!confirmed) {
      reportFailure(new AppError("cancelled", "Deletion cancelled"), {
        json: json,
      });

      return;
    }
  }

  let config: AgentConfig;

  try {
    config = await agentConfig();
  } catch (error) {
    reportFailure(CliInputError.from(error), {
      json: json,
      result: { taskId: plan.taskId, runId: plan.runId },
    });

    return;
  }

  try {
    const request: ScheduleRequest = (method, params = {}) => localRequest(config, method, params);
    const reply = await plan.execute(request);

    writeResult(reply, JSON.stringify(reply, null, 2), { json: json });
  } catch (error) {
    let failure = error;

    if (
      error instanceof OperationError &&
      error.result !== null &&
      typeof error.result === "object" &&
      !Array.isArray(error.result)
    ) {
      const partial = error.result;

      failure = OperationError.from(asError(error), error.outcome, {
        ...partial,
        ...(!Object.hasOwn(partial, "taskId") && plan.taskId !== undefined
          ? { taskId: plan.taskId }
          : {}),
        ...(!Object.hasOwn(partial, "runId") && plan.runId !== undefined
          ? { runId: plan.runId }
          : {}),
      });
    }

    reportFailure(failure, {
      json: json,
      result: { taskId: plan.taskId, runId: plan.runId },
      verification: plan.verification,
    });
  }
}
