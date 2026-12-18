import {
  maxTerminalTimeoutMs,
  type RpcParams,
  type RpcResult,
  type ScreenWaitResult,
  type TerminalPosition,
  type TerminalScreen,
  type TerminalEndedResult,
  AppError,
  programStates,
  type ScreenOptions,
} from "../../protocol/index.js";
import { ApiError } from "../../protocol/client.js";
import { writeResult, writeScreenResult } from "./output.js";
import { cliEntries, type TerminalPlan, type Transport } from "./options.js";

const containsPollIntervalMs = 200;
// Node timers overflow beyond this value; the transport keeps its own request limit.
const maxNodeTimerMs = 2 ** 31 - 1;

class ObservationDeadline {
  readonly at: number;
  constructor(timeoutMs: number) {
    this.at = Date.now() + timeoutMs;
  }

  get expired(): boolean {
    return Date.now() >= this.at;
  }

  get segmentEnd(): number {
    return Math.min(this.at, Date.now() + maxTerminalTimeoutMs);
  }

  get segmentMs(): number {
    return Math.max(1, this.segmentEnd - Date.now());
  }
}

function containsText(screen: TerminalScreen, text: string): boolean {
  return screen.screen
    .map((line, index) => `${index && !line.wrapped ? "\n" : ""}${line.text}`)
    .join("")
    .includes(text);
}

export async function waitForText(
  snapshot: () => Promise<TerminalScreen | TerminalEndedResult>,
  change: (after: TerminalPosition, timeoutMs: number) => Promise<ScreenWaitResult>,
  text: string,
  timeoutMs: number,
): Promise<ScreenWaitResult | { reason: "matched"; snapshot: TerminalScreen }> {
  const deadline = new ObservationDeadline(timeoutMs);
  let lastPollAt = Date.now();
  const initial = await snapshot();

  if ("reason" in initial && initial.reason === "ended") {
    return initial;
  }

  if (!("screen" in initial)) {
    throw new AppError("io_error", "Initial snapshot did not contain a screen");
  }

  let screen = initial;

  for (;;) {
    if (containsText(screen, text)) {
      return { reason: "matched", snapshot: screen };
    }

    const nextPollAt = Math.min(lastPollAt + containsPollIntervalMs, deadline.at);

    while (Date.now() < nextPollAt) {
      await new Promise((resolve) => setTimeout(resolve, nextPollAt - Date.now()));
    }

    if (deadline.expired) {
      return { reason: "timeout", snapshot: screen };
    }

    lastPollAt = Date.now();
    const reply = await change(screen.position, deadline.segmentMs);

    if (reply.reason === "reset" || reply.reason === "ended") {
      return reply;
    }

    screen = reply.snapshot;
  }
}

export async function waitForProgramState(
  wait: (after: TerminalPosition | undefined, timeoutMs: number) => Promise<ScreenWaitResult>,
  after: TerminalPosition | undefined,
  timeoutMs: number,
): Promise<ScreenWaitResult> {
  const deadline = new ObservationDeadline(timeoutMs);
  let cursor = after;

  for (;;) {
    const reply = await wait(cursor, deadline.segmentMs);

    if (reply.reason !== "timeout" || deadline.expired) {
      return reply;
    }

    cursor = reply.snapshot.position;
  }
}

type ObservationCommand = "terminal snapshot" | "terminal send" | "terminal wait";

type ObservationPlan = {
  [Command in ObservationCommand]: Omit<Extract<TerminalPlan, { command: Command }>, "target">;
}[ObservationCommand];

export interface TerminalObserverRpc {
  snapshot(
    params: RpcParams<"sessions.snapshot">,
    signal?: AbortSignal,
  ): Promise<RpcResult<"sessions.snapshot">>;
  send(params: RpcParams<"sessions.send">): Promise<RpcResult<"sessions.send">>;
  wait(params: RpcParams<"sessions.wait">): Promise<RpcResult<"sessions.wait">>;
}

type SessionTarget = Pick<RpcParams<"sessions.send">, "workspaceId" | "sessionId">;

export async function waitForTerminalEnd(
  target: SessionTarget,
  rpc: Pick<TerminalObserverRpc, "wait">,
  options: ScreenOptions & { timeoutMs: number },
): Promise<ScreenWaitResult> {
  const deadline = new ObservationDeadline(options.timeoutMs);
  let cursor: TerminalPosition | undefined;

  for (;;) {
    const segmentEnd = deadline.segmentEnd;

    try {
      const reply = await rpc.wait({
        ...target,
        mode: "state",
        states: [...programStates],
        after: cursor,
        timeoutMs: Math.max(1, segmentEnd - Date.now()),
        tail: options.tail,
        attrs: options.attrs,
      });

      if (reply.reason === "ended") {
        return reply;
      }

      if (deadline.expired) {
        return { reason: "timeout", snapshot: reply.snapshot };
      }

      cursor = reply.snapshot.position;
    } catch (error) {
      if (
        !(error instanceof AppError || error instanceof ApiError) ||
        error.code !== "recording_unavailable"
      ) {
        throw error;
      }

      cursor = undefined;
      if (deadline.expired) {
        throw error;
      }

      const remaining = segmentEnd - Date.now();

      if (remaining > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, remaining));
      }
    }
  }
}

export async function observeTerminalCommand(
  plan: ObservationPlan,
  target: SessionTarget,
  rpc: TerminalObserverRpc,
  context: { entry: Transport; continuation?: string } = { entry: "remote" },
): Promise<void> {
  const { entry, continuation } = context;

  if (plan.command === "terminal snapshot") {
    return writeScreenResult(await rpc.snapshot({ ...target, ...plan.params }), {
      json: plan.json,
      attrs: plan.params.attrs,
    });
  }

  if (plan.command === "terminal send") {
    const reply = await rpc.send({ ...target, ...plan.params });

    return writeResult(
      reply,
      `Input handled.\nbefore=${reply.before.epoch}:${reply.before.seq}\ninput=${reply.input.epoch}:${reply.input.inputSeq}`,
      { json: plan.json },
    );
  }

  const params = plan.params;

  if (params.mode === "exit") {
    const reply = await waitForTerminalEnd(target, rpc, params);

    return writeScreenResult(reply, {
      json: plan.json,
      attrs: params.attrs,
      verification: reply.reason === "timeout" ? continuation : undefined,
    });
  }

  if (params.mode === "state") {
    const { timeoutMs, after, ...observation } = params;

    const reply = await waitForProgramState(
      (cursor, segmentMs) =>
        rpc.wait({ ...target, ...observation, after: cursor, timeoutMs: segmentMs }),
      after,
      timeoutMs,
    );

    return writeScreenResult(reply, {
      json: plan.json,
      attrs: params.attrs,
      verification: reply.reason === "timeout" ? continuation : undefined,
    });
  }

  if (params.mode === "contains") {
    const { tail, attrs, contains, timeoutMs } = params;

    const reply = await waitForText(
      () =>
        rpc
          .snapshot(
            { ...target, tail, attrs },
            AbortSignal.timeout(
              Math.min(
                timeoutMs,
                maxNodeTimerMs,
                cliEntries[entry].snapshotTimeoutMs ?? maxNodeTimerMs,
              ),
            ),
          )
          .then((reply) => {
            if (reply.reason === "ended") {
              return reply;
            }

            const screen: TerminalScreen & { reason?: string } = { ...reply };

            delete screen.reason;

            return screen;
          }),
      (after, segmentMs) =>
        rpc.wait({ ...target, mode: "change", after, tail, attrs, timeoutMs: segmentMs }),
      contains,
      timeoutMs,
    );

    return writeScreenResult(reply, {
      json: plan.json,
      attrs,
      verification: reply.reason === "timeout" ? continuation : undefined,
    });
  }

  const reply = await rpc.wait({ ...target, ...params });

  return writeScreenResult(reply, {
    json: plan.json,
    attrs: params.attrs,
    verification: reply.reason === "timeout" ? continuation : undefined,
  });
}
