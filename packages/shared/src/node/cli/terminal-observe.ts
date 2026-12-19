import {
  defaultTerminalWaitTimeoutMs,
  limits,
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
import { writeResult, writeScreenResult, type ScreenObservation } from "./output.js";
import type { TerminalPlan, Transport, WaitParameters } from "./options.js";

const pollIntervalMs: number = 200;

export const waitReplyGraceMs: Readonly<Record<Transport, number>> = {
  local: 250,
  remote: 5_000,
};

interface ObservationTiming {
  entry: Transport;
  timeoutMs: number;
}

interface ObservationRead {
  startedAt: number;
  signal: AbortSignal;
  segmentMs: number;
  attempt: "initial" | "retry";
}

function missingScreenTimeout(): AppError {
  return new AppError("timeout", "Terminal wait timed out before a screen was received.");
}

function classifyReadTimeout(error: unknown, signal: AbortSignal): AppError | undefined {
  if (error instanceof AppError || error instanceof ApiError) {
    if (error.code === "timeout") {
      // A missing recorder acknowledgement leaves no write outcome to resolve for a read.
      return new AppError("timeout", error.message, error.details);
    }

    if (error.code !== "io_error" || !signal.aborted) {
      return undefined;
    }
  } else if (!signal.aborted) {
    // The local HTTP client can have a shorter configured timeout than the observation.
    const cause: unknown =
      error instanceof Error && error.name === "AbortError" ? error.cause : error;

    if (!(cause instanceof DOMException) || cause.name !== "TimeoutError") {
      return undefined;
    }
  }

  return missingScreenTimeout();
}

class ObservationDeadline {
  private readonly observeUntil: number;
  private readonly waitReplyUntil: number;

  constructor({ entry, timeoutMs }: ObservationTiming) {
    this.observeUntil = performance.now() + timeoutMs;
    this.waitReplyUntil = this.observeUntil + waitReplyGraceMs[entry];
  }

  get expired(): boolean {
    return performance.now() >= this.observeUntil;
  }

  async waitUntil(nextReadAt: number): Promise<void> {
    const resumeAt: number = Math.min(nextReadAt, this.observeUntil);

    while (performance.now() < resumeAt) {
      await new Promise<void>((resolve: () => void): void => {
        setTimeout(resolve, Math.ceil(resumeAt - performance.now()));
      });
    }
  }

  async readWithSpacedRetries<Result extends TerminalScreen | ScreenWaitResult | undefined>(
    method: "snapshot" | "wait",
    request: (read: ObservationRead) => Promise<Result>,
  ): Promise<Result> {
    const replyBy: number = method === "wait" ? this.waitReplyUntil : this.observeUntil;
    let attempt: ObservationRead["attempt"] = "initial";

    for (;;) {
      const startedAt: number = performance.now();
      const requestMs: number = Math.min(Math.ceil(replyBy - startedAt), limits.interactionTimeout);

      if (requestMs <= 0) {
        throw missingScreenTimeout();
      }

      // The final check after recording loss still needs a positive device timeout.
      const remainingMs: number = Math.ceil(this.observeUntil - startedAt);
      const segmentMs: number = Math.max(1, Math.min(remainingMs, maxTerminalTimeoutMs));
      const signal: AbortSignal = AbortSignal.timeout(requestMs);
      let result: Result;

      try {
        result = await request({ startedAt, signal, segmentMs, attempt });
      } catch (error: unknown) {
        const timeout: AppError | undefined = classifyReadTimeout(error, signal);

        if (!timeout) {
          throw error;
        }

        await this.waitUntil(startedAt + pollIntervalMs);
        if (this.expired) {
          throw timeout;
        }

        attempt = "retry";
        continue;
      }

      // After an event loop stall the reply can run before the abort timer.
      if (performance.now() > replyBy) {
        throw missingScreenTimeout();
      }

      return result;
    }
  }
}

function containsText(screen: TerminalScreen, text: string): boolean {
  return screen.screen
    .map((line, index) => `${index && !line.wrapped ? "\n" : ""}${line.text}`)
    .join("")
    .includes(text);
}

export async function waitForText(
  snapshot: (signal: AbortSignal) => Promise<TerminalScreen | TerminalEndedResult>,
  change: (
    after: TerminalPosition,
    timeoutMs: number,
    signal: AbortSignal,
  ) => Promise<ScreenWaitResult>,
  text: string,
  timing: ObservationTiming,
): Promise<ScreenWaitResult | { reason: "matched"; snapshot: TerminalScreen }> {
  const deadline: ObservationDeadline = new ObservationDeadline(timing);
  let lastPollAt: number = performance.now();

  const initial: TerminalScreen | TerminalEndedResult = await deadline.readWithSpacedRetries(
    "snapshot",
    ({ startedAt, signal }: ObservationRead): Promise<TerminalScreen | TerminalEndedResult> => {
      lastPollAt = startedAt;

      return snapshot(signal);
    },
  );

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

    await deadline.waitUntil(lastPollAt + pollIntervalMs);

    if (deadline.expired) {
      return { reason: "timeout", snapshot: screen };
    }

    const reply: ScreenWaitResult = await deadline.readWithSpacedRetries(
      "wait",
      ({ startedAt, signal, segmentMs }: ObservationRead): Promise<ScreenWaitResult> => {
        lastPollAt = startedAt;

        return change(screen.position, segmentMs, signal);
      },
    );

    if (reply.reason === "reset" || reply.reason === "ended") {
      return reply;
    }

    screen = reply.snapshot;
  }
}

export async function waitForProgramState(
  wait: (
    after: TerminalPosition | undefined,
    timeoutMs: number,
    signal: AbortSignal,
  ) => Promise<ScreenWaitResult>,
  after: TerminalPosition | undefined,
  timing: ObservationTiming,
): Promise<ScreenWaitResult> {
  const deadline: ObservationDeadline = new ObservationDeadline(timing);
  let cursor: TerminalPosition | undefined = after;

  for (;;) {
    const reply: ScreenWaitResult = await deadline.readWithSpacedRetries(
      "wait",
      ({ signal, segmentMs }: ObservationRead): Promise<ScreenWaitResult> =>
        wait(cursor, segmentMs, signal),
    );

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
  wait(
    params: RpcParams<"sessions.wait">,
    signal: AbortSignal,
  ): Promise<RpcResult<"sessions.wait">>;
}

type SessionTarget = Pick<RpcParams<"sessions.send">, "workspaceId" | "sessionId">;

export async function waitForTerminalEnd(
  target: SessionTarget,
  rpc: Pick<TerminalObserverRpc, "wait">,
  options: ScreenOptions & ObservationTiming,
): Promise<ScreenWaitResult> {
  const deadline: ObservationDeadline = new ObservationDeadline(options);
  let cursor: TerminalPosition | undefined;

  async function waitForExitSegment({
    startedAt,
    signal,
    segmentMs,
  }: ObservationRead): Promise<ScreenWaitResult | undefined> {
    try {
      return await rpc.wait(
        {
          ...target,
          mode: "state",
          states: [...programStates],
          after: cursor,
          timeoutMs: segmentMs,
          tail: options.tail,
          attrs: options.attrs,
        },
        signal,
      );
    } catch (error: unknown) {
      if (!(error instanceof AppError || error instanceof ApiError)) {
        throw error;
      }

      if (error.code !== "recording_unavailable" || deadline.expired) {
        throw error;
      }

      await deadline.waitUntil(startedAt + segmentMs);
    }
  }

  for (;;) {
    const reply: ScreenWaitResult | undefined = await deadline.readWithSpacedRetries(
      "wait",
      waitForExitSegment,
    );

    if (reply?.reason === "ended") {
      return reply;
    }

    if (reply && deadline.expired) {
      return { reason: "timeout", snapshot: reply.snapshot };
    }

    cursor = reply?.snapshot.position;
  }
}

export async function observeTerminalCommand(
  plan: ObservationPlan,
  target: SessionTarget,
  rpc: TerminalObserverRpc,
  { entry, continuation }: { entry: Transport; continuation?: string },
): Promise<void> {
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

  const params: WaitParameters = plan.params;
  let reply: ScreenObservation;

  if (params.mode === "exit") {
    reply = await waitForTerminalEnd(target, rpc, { entry, ...params });
  } else if (params.mode === "state") {
    const { timeoutMs, after, ...observation } = params;

    reply = await waitForProgramState(
      (
        cursor: TerminalPosition | undefined,
        segmentMs: number,
        signal: AbortSignal,
      ): Promise<ScreenWaitResult> =>
        rpc.wait({ ...target, ...observation, after: cursor, timeoutMs: segmentMs }, signal),
      after,
      { entry, timeoutMs },
    );
  } else if (params.mode === "contains") {
    const { tail, attrs, contains, timeoutMs } = params;

    reply = await waitForText(
      async (signal: AbortSignal): Promise<TerminalScreen | TerminalEndedResult> => {
        const initial: RpcResult<"sessions.snapshot"> = await rpc.snapshot(
          { ...target, tail, attrs },
          signal,
        );

        if (initial.reason === "ended") {
          return initial;
        }

        const screen: TerminalScreen & { reason?: string } = { ...initial };

        delete screen.reason;

        return screen;
      },
      (
        after: TerminalPosition,
        segmentMs: number,
        signal: AbortSignal,
      ): Promise<ScreenWaitResult> =>
        rpc.wait({ ...target, mode: "change", after, tail, attrs, timeoutMs: segmentMs }, signal),
      contains,
      { entry, timeoutMs },
    );
  } else {
    const deadline: ObservationDeadline = new ObservationDeadline({
      entry,
      timeoutMs: params.timeoutMs ?? defaultTerminalWaitTimeoutMs,
    });

    reply = await deadline.readWithSpacedRetries(
      "wait",
      ({ signal, segmentMs, attempt }: ObservationRead): Promise<ScreenWaitResult> =>
        rpc.wait(
          {
            ...target,
            ...params,
            // Preserve omitted device defaults on the first request. Retries have only the time left.
            timeoutMs: attempt === "initial" ? params.timeoutMs : segmentMs,
          },
          signal,
        ),
    );
  }

  return writeScreenResult(reply, {
    json: plan.json,
    attrs: params.attrs,
    verification: reply.reason === "timeout" ? continuation : undefined,
  });
}
