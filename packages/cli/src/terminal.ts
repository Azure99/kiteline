import { string, rpcTraits } from "@kiteline/shared/protocol";
import { ApiError } from "@kiteline/shared/protocol/client";
import { workspacePath } from "@kiteline/shared/protocol/navigation";
import { target } from "./config.js";
import { client, remote } from "./client.js";
import { writeResult, executeTerminalCommand, cliRequestFailure } from "@kiteline/shared/node/cli";
import type { TerminalPlan, WebUrlPlan } from "@kiteline/shared/node/cli";

export async function terminal(plan: TerminalPlan, api: ReturnType<typeof client>): Promise<void> {
  return executeTerminalCommand(plan, {
    entry: "remote",
    workspace: target,
    session: target,
    request: async (selected, ...args) => {
      try {
        return await remote(api.rpc<typeof args>(string(selected.deviceId, "device"), ...args));
      } catch (error) {
        const [method] = args;

        throw cliRequestFailure(error, rpcTraits[method].responseLoss);
      }
    },
  });
}

export async function webUrl(
  plan: WebUrlPlan,
  api: ReturnType<typeof client>,
  server: string,
): Promise<void> {
  if (plan.target.kind === "workspace") {
    const { deviceId, workspaceId } = await target(plan.target);

    await remote(api.rpc(deviceId, "sessions.list", { workspaceId }));

    const url = new URL(workspacePath(deviceId, workspaceId, "files", { file: plan.path }), server)
      .href;

    return writeResult({ url }, url, { json: plan.json });
  }

  const { deviceId, workspaceId, sessionId } = await target(plan.target);
  const reply = await remote(api.rpc(deviceId, "sessions.list", { workspaceId }));

  if (
    !reply.sessions.some(
      (session) => session.workspaceId === workspaceId && session.id === sessionId,
    )
  ) {
    throw new ApiError("not_found", "Terminal is not in this workspace; check terminal list");
  }

  const url = new URL(
    workspacePath(deviceId, workspaceId, "terminal", { session: sessionId }),
    server,
  ).href;

  return writeResult({ url }, url, { json: plan.json });
}
