import {
  maxTerminalTimeoutMs,
  type RpcParams,
  type RpcResult,
  type ScreenWaitResult,
  type TerminalPosition,
  type TerminalScreen,
} from "@kiteline/shared/protocol";
import { result, screenResult } from "./output.js";
import type { TerminalPlan } from "./options.js";

function containsText(screen: TerminalScreen, text: string) {
  return screen.screen
    .map((line, index) => `${index && !line.wrapped ? "\n" : ""}${line.text}`)
    .join("")
    .includes(text);
}

export async function waitForText(
  snapshot: () => Promise<TerminalScreen>,
  change: (after: TerminalPosition, timeoutMs: number) => Promise<ScreenWaitResult>,
  text: string,
  timeoutMs: number,
): Promise<ScreenWaitResult | { reason: "matched"; snapshot: TerminalScreen }> {
  const deadline = Date.now() + timeoutMs;
  let lastPollAt = Date.now();
  let screen = await snapshot();
  for (;;) {
    if (containsText(screen, text)) return { reason: "matched", snapshot: screen };
    const nextPollAt = Math.min(lastPollAt + 200, deadline);
    while (Date.now() < nextPollAt)
      await new Promise((resolve) => setTimeout(resolve, nextPollAt - Date.now()));
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { reason: "timeout", snapshot: screen };
    lastPollAt = Date.now();
    const reply = await change(screen.position, Math.min(maxTerminalTimeoutMs, remaining));
    if (reply.reason === "reset") return reply;
    screen = reply.snapshot;
  }
}

export async function waitForProgramState(
  wait: (after: TerminalPosition | undefined, timeoutMs: number) => Promise<ScreenWaitResult>,
  after: TerminalPosition | undefined,
  timeoutMs: number,
): Promise<ScreenWaitResult> {
  const deadline = Date.now() + timeoutMs;
  let cursor = after;
  for (;;) {
    const reply = await wait(
      cursor,
      Math.max(1, Math.min(maxTerminalTimeoutMs, deadline - Date.now())),
    );
    if (reply.reason !== "timeout" || Date.now() >= deadline) return reply;
    cursor = reply.snapshot.position;
  }
}

type ObservationPlan = Extract<
  TerminalPlan,
  { command: "terminal snapshot" | "terminal send" | "terminal wait" }
>;
export interface TerminalObserverRpc {
  snapshot(params: RpcParams<"sessions.snapshot">): Promise<RpcResult<"sessions.snapshot">>;
  send(params: RpcParams<"sessions.send">): Promise<RpcResult<"sessions.send">>;
  wait(params: RpcParams<"sessions.wait">): Promise<RpcResult<"sessions.wait">>;
}
type SessionTarget = Pick<RpcParams<"sessions.send">, "workspaceId" | "sessionId">;

export async function observeTerminalCommand(
  plan: ObservationPlan,
  target: SessionTarget,
  rpc: TerminalObserverRpc,
) {
  if (plan.command === "terminal snapshot")
    return screenResult(await rpc.snapshot({ ...target, ...plan.params }), plan.json);
  if (plan.command === "terminal send") {
    const reply = await rpc.send({ ...target, ...plan.params });
    return result(
      reply,
      `Input handled.\nbefore=${reply.before.epoch}:${reply.before.seq}\ninput=${reply.input.epoch}:${reply.input.inputSeq}`,
      plan.json,
    );
  }
  const params = plan.params;
  if (params.mode === "state") {
    const { timeoutMs, after, ...observation } = params;
    const reply = await waitForProgramState(
      (cursor, segmentMs) =>
        rpc.wait({ ...target, ...observation, after: cursor, timeoutMs: segmentMs }),
      after,
      timeoutMs,
    );
    return screenResult(reply, plan.json);
  }
  if (params.mode === "contains") {
    const { tail, attrs, contains, timeoutMs } = params;
    const reply = await waitForText(
      () =>
        rpc
          .snapshot({ ...target, tail, attrs })
          .then(({ reason: _reason, ...screen }) => screen as TerminalScreen),
      (after, segmentMs) =>
        rpc.wait({ ...target, mode: "change", after, tail, attrs, timeoutMs: segmentMs }),
      contains,
      timeoutMs,
    );
    return screenResult(reply, plan.json);
  }
  return screenResult(await rpc.wait({ ...target, ...params }), plan.json);
}
