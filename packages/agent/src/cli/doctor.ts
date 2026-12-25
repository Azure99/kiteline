import { reportFailure, writeResult } from "@kiteline/shared/node/cli";
import { AppError, asError } from "@kiteline/shared/protocol";
import { agentConfig, agentPaths, defaultAgentLimits } from "../config.js";
import { diagnose, type DoctorReport } from "../doctor.js";
import { localRequest } from "../local.js";

export async function doctorCli({ json }: { json?: boolean } = {}): Promise<void> {
  const config = { ...(await agentPaths()), limits: defaultAgentLimits };
  let report: DoctorReport;

  try {
    report = await localRequest<DoctorReport>(config, "doctor");
  } catch (error) {
    if (error instanceof AppError) {
      reportFailure(error, { json });

      return;
    }

    report = await diagnose(config, AbortSignal.timeout(config.limits.rpcTimeout));
    try {
      await agentConfig();
    } catch (error) {
      report.items.push({
        name: "Configuration on disk",
        status: "error",
        detail: asError(error).message,
      });
    }

    report.items.unshift({
      name: "Local connection",
      status: "warn",
      detail: asError(error).message,
    });
  }

  const failed = report.items.some((item) => item.status === "error");

  const text = report.items
    .map((item) => `[${item.status}] ${item.name}: ${item.detail}`)
    .join("\n");

  if (failed) {
    if (!json) {
      process.stdout.write(text + "\n");
    }

    reportFailure(new AppError("io_error", "Doctor checks failed"), { json, result: report });

    return;
  }

  writeResult(report, text, { json });
}
