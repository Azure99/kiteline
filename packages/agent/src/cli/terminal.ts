import { resolve } from "node:path";
import {
  string,
  rpcTraits,
  type Workspace,
  type RpcMethod,
  type RpcResult,
} from "@kiteline/shared/protocol";
import type { LocalMetadata } from "@kiteline/shared/protocol/ipc";
import {
  CliInputError,
  cliRequestFailure,
  writeResult,
  workspaceLines,
  reportFailure,
  executeTerminalCommand,
  executeMetadataCommand,
  commandVerification,
  type CommandPlan,
  type SessionSelection,
  type WorkspaceSelection,
  type SelectedTarget,
} from "@kiteline/shared/node/cli";
import type { AgentConfig } from "../config.js";
import { localRequest } from "../local.js";

type LocalCommand = Extract<CommandPlan, { route: "metadata" | "workspace" | "terminal" }>;
function workspaceTarget(selection: WorkspaceSelection): { workspaceId: string } {
  try {
    return {
      workspaceId: string(
        selection.workspace ?? process.env.KITELINE_WORKSPACE_ID,
        "workspace: use --workspace or KITELINE_WORKSPACE_ID",
      ),
    };
  } catch (error) {
    throw CliInputError.from(error);
  }
}
function sessionTarget(selection: SessionSelection): { workspaceId: string; sessionId: string } {
  try {
    const workspace = workspaceTarget({ ...selection, kind: "workspace" });
    return {
      ...workspace,
      sessionId: string(
        selection.session ?? process.env.KITELINE_SESSION_ID,
        "session: use --session or KITELINE_SESSION_ID",
      ),
    };
  } catch (error) {
    throw CliInputError.from(error);
  }
}

export async function terminalCli(
  loadConfig: () => Promise<AgentConfig>,
  plan: LocalCommand,
): Promise<void> {
  let config: AgentConfig;
  try {
    config = await loadConfig();
  } catch (error) {
    throw CliInputError.from(error);
  }
  async function request<T>(
    method: RpcMethod | "metadata.get" | "workspaces.list",
    params: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<T> {
    try {
      return await localRequest<T>(config, method, params, signal);
    } catch (error) {
      throw cliRequestFailure(
        error,
        "local",
        method === "metadata.get" || method === "workspaces.list"
          ? "read-error"
          : rpcTraits[method].responseLoss,
      );
    }
  }
  if (plan.route === "terminal") {
    return executeTerminalCommand(plan, {
      entry: "local",
      workspace: async (selection) => workspaceTarget(selection),
      session: async (selection) => sessionTarget(selection),
      request: (_selected, ...[method, params, signal]) => request(method, { ...params }, signal),
    });
  }
  const selected: SelectedTarget =
    plan.command === "workspace remove" ? workspaceTarget(plan.target) : {};
  try {
    if (
      plan.command === "targets" ||
      plan.command === "workspace list" ||
      plan.command === "shortcuts list"
    )
      return await executeMetadataCommand(plan, {
        targets: async () => {
          const reply = await request<LocalMetadata>("metadata.get");
          return { devices: [{ id: reply.device.id, workspaces: reply.snapshot.workspaces }] };
        },
        workspaces: () => request<{ workspaces: Workspace[] }>("workspaces.list"),
        shortcuts: async () => {
          const reply = await request<LocalMetadata>("metadata.get");
          return { shortcuts: reply.snapshot.shortcuts };
        },
      });
    switch (plan.command) {
      case "workspace add": {
        const reply = await request<Workspace>("workspaces.add", {
          absolutePath: resolve(plan.path ?? process.cwd()),
          name: plan.name,
        });
        return writeResult(reply, workspaceLines([reply]), plan);
      }
      case "workspace remove": {
        const reply = await request<RpcResult<"workspaces.remove">>("workspaces.remove", {
          ...selected,
        });
        return writeResult(reply, `Workspace ${selected.workspaceId} removed.`, plan);
      }
    }
  } catch (error) {
    return reportFailure(error, {
      json: plan.json,
      ...commandVerification("local", plan, selected),
    });
  }
}
