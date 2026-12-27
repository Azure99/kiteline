import type { RpcArguments, RpcParams, RpcResult } from "../../protocol/index.js";
import {
  unconfirmedTerminalCreation,
  type UnconfirmedTerminalCreation,
} from "../../protocol/client.js";
import type { TerminalPlan, Transport, WorkspaceSelection, SessionSelection } from "./options.js";
import {
  writeResult,
  writeScreenResult,
  sessionResult,
  sessionDescription,
  sessionLines,
  describeFailure,
  reportFailure,
  type CliFailure,
} from "./output.js";
import { createTerminalCommand } from "./create.js";
import {
  observeTerminalCommand,
  waitForActivity,
  type TerminalObserverRpc,
} from "./terminal-observe.js";
import {
  commandVerification,
  waitContinuation,
  type SelectedTarget,
  type Verification,
} from "./verification.js";

type TerminalMethod =
  | "sessions.list"
  | "sessions.create"
  | "sessions.end"
  | "sessions.snapshot"
  | "sessions.send"
  | "sessions.wait"
  | "sessions.resize"
  | "sessions.recover";

type TerminalArguments = Extract<
  RpcArguments,
  [method: TerminalMethod, params: RpcParams<TerminalMethod>, signal?: AbortSignal]
>;

interface WorkspaceTarget {
  workspaceId: string;
  deviceId?: string;
}

interface SessionTarget extends WorkspaceTarget {
  sessionId: string;
}

export interface TerminalCommandAccess {
  entry: Transport;
  workspace(selection: WorkspaceSelection): Promise<WorkspaceTarget>;
  session(selection: SessionSelection): Promise<SessionTarget>;
  request<A extends TerminalArguments>(
    target: SelectedTarget,
    ...args: A
  ): Promise<RpcResult<A[0]>>;
}

export async function executeTerminalCommand(
  plan: TerminalPlan,
  access: TerminalCommandAccess,
): Promise<void> {
  if (plan.command === "terminal list") {
    const selected: SelectedTarget =
      plan.target.kind === "allLocal" ? {} : await access.workspace(plan.target);

    try {
      const reply = await access.request(selected, "sessions.list", {
        workspaceId: selected.workspaceId,
      });

      const { sessions, ended } = reply;

      return writeResult(sessionResult(sessions, ended), sessionLines(sessions, ended), plan);
    } catch (error) {
      return reportFailure(error, {
        json: plan.json,
        ...commandVerification(access.entry, plan, selected),
      });
    }
  }

  if (plan.command === "terminal create") {
    const selected = await access.workspace(plan.target);

    try {
      return await createTerminalCommand(
        plan,
        selected.workspaceId,
        {
          create: (params) => access.request(selected, "sessions.create", params),
          wait: (params, signal) => access.request(selected, "sessions.wait", params, signal),
        },
        { entry: access.entry, target: selected },
      );
    } catch (error) {
      const { outcome, detail }: CliFailure = describeFailure(error);

      if (outcome === "failed" && detail.code === "recording_unavailable") {
        return reportFailure(error, { json: plan.json });
      }

      const creation: UnconfirmedTerminalCreation | undefined = unconfirmedTerminalCreation(error);
      const list: Verification = commandVerification(access.entry, plan, selected);
      let sessionVerification: string | undefined;

      if (creation) {
        sessionVerification = commandVerification(access.entry, plan, {
          ...selected,
          sessionId: creation.sessionId,
        }).verification;

        if (creation.startupRejected) {
          list.verificationNote =
            "The program may have run. Check the results before trying again.";
        }
      }

      return reportFailure(error, {
        json: plan.json,
        ...list,
        sessionVerification,
      });
    }
  }

  if ("any" in plan) {
    const selected = await access.workspace({ ...plan.target, kind: "workspace" });
    const continuation = waitContinuation(access.entry, selected, plan.any, plan);

    try {
      const reply = await waitForActivity(
        (params, signal) => access.request(selected, "sessions.wait", params, signal),
        plan.any,
        { entry: access.entry, workspaceId: selected.workspaceId },
      );

      return writeScreenResult(reply, {
        json: plan.json,
        attrs: plan.any.attrs,
        verification: reply.reason === "timeout" ? continuation : undefined,
      });
    } catch (error) {
      return reportFailure(error, { json: plan.json, continuation });
    }
  }

  const selected = await access.session(plan.target);
  const target = { workspaceId: selected.workspaceId, sessionId: selected.sessionId };

  const continuation =
    plan.command === "terminal wait"
      ? waitContinuation(access.entry, selected, plan.params, plan)
      : undefined;

  try {
    switch (plan.command) {
      case "terminal end": {
        const reply = await access.request(selected, "sessions.end", target);

        return writeResult(reply, `Terminal ${target.sessionId} ended.`, plan);
      }

      case "terminal snapshot":
      case "terminal send":
      case "terminal wait": {
        const rpc: TerminalObserverRpc = {
          snapshot: (params, signal) =>
            access.request(selected, "sessions.snapshot", params, signal),
          send: (params) => access.request(selected, "sessions.send", params),
          wait: (params, signal) => access.request(selected, "sessions.wait", params, signal),
        };

        return await observeTerminalCommand(plan, target, rpc, {
          entry: access.entry,
          continuation,
        });
      }

      case "terminal resize": {
        const reply = await access.request(selected, "sessions.resize", {
          ...target,
          ...plan.params,
        });

        return writeResult(reply, `Shared terminal resized to ${reply.cols}x${reply.rows}.`, plan);
      }

      case "terminal recover": {
        const reply = await access.request(selected, "sessions.recover", target);

        return writeResult(
          reply,
          `${sessionDescription(reply)}\nUse terminal list or snapshot to observe recovery.`,
          plan,
        );
      }
    }
  } catch (error) {
    return reportFailure(error, {
      json: plan.json,
      ...(continuation ? { continuation } : commandVerification(access.entry, plan, selected)),
    });
  }
}
