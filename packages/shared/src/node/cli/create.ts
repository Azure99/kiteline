import {
  OperationError,
  asError,
  peerErrorCode,
  type RpcParams,
  type RpcResult,
  type ScreenWaitResult,
} from "../../protocol/index.js";
import { ApiError } from "../../protocol/client.js";
import type { CreatePlan, Transport } from "./options.js";
import { writeResult, writeScreenResult, sessionDescription, reportFailure } from "./output.js";
import { waitForTerminalEnd, type TerminalObserverRpc } from "./terminal-observe.js";
import { waitContinuation, type SelectedTarget } from "./verification.js";

export async function createTerminalCommand(
  plan: Omit<CreatePlan, "target">,
  workspaceId: string,
  rpc: Pick<TerminalObserverRpc, "wait"> & {
    create(params: RpcParams<"sessions.create">): Promise<RpcResult<"sessions.create">>;
  },
  context: { entry: Transport; target: SelectedTarget },
): Promise<void> {
  const session = await rpc.create({ workspaceId, ...plan.params });

  if (!plan.wait) {
    return writeResult(session, sessionDescription(session), { json: plan.json });
  }

  process.stderr.write(`sessionId=${session.id}\n`);
  const target = { workspaceId, sessionId: session.id };

  const continuation = waitContinuation(
    context.entry,
    { ...context.target, ...target },
    {
      mode: "exit",
      ...plan.observation,
    },
    plan,
  );

  let reply: ScreenWaitResult;

  try {
    reply = await waitForTerminalEnd(target, rpc, { entry: context.entry, ...plan.observation });
  } catch (error) {
    const detail =
      error instanceof ApiError
        ? { code: peerErrorCode(error.code), message: error.message, details: error.details }
        : asError(error);

    return reportFailure(
      OperationError.from(detail, "partial", { sessionId: session.id, session }),
      {
        json: plan.json,
        verification: continuation,
      },
    );
  }

  const verification = reply.reason === "timeout" ? continuation : undefined;

  const value = {
    sessionId: session.id,
    ...(reply.reason === "ended" ? {} : { session }),
    ...reply,
  };

  if (plan.json) {
    return writeResult(value, "", { json: true, verification });
  }

  writeScreenResult(reply, { json: false, attrs: plan.observation.attrs, verification });
}
