import {
  AppError,
  checkEnvironment,
  checkMetadata,
  integer,
  limits,
  peerErrorCode,
  record,
  string,
  type FileProgress,
  type Reply,
  type ProgramStatusSummary,
  type SessionChange,
  type SessionInfo,
  type SessionRow,
  parseProgramStates,
  programStatusRecordLimit,
  type TerminalNotice,
  type WorkspaceEvent,
} from "@kiteline/shared/protocol";

export function parseHello(message: Record<string, unknown>) {
  return {
    environment: checkEnvironment(message.environment),
    editorBytes: integer(message.editorBytes, "editorBytes", 1, Number.MAX_SAFE_INTEGER),
    snapshot: checkMetadata(message.snapshot),
  };
}

function parseProgramSummary(value: unknown): ProgramStatusSummary | undefined {
  if (value === undefined) {
    return;
  }

  const summary = record(value);
  const records = integer(summary.records, "records", 0, programStatusRecordLimit);

  const states =
    Array.isArray(summary.states) && summary.states.length === 0
      ? []
      : parseProgramStates(summary.states);

  const rootState =
    summary.rootState === undefined ? undefined : parseProgramStates([summary.rootState]).at(0);

  return { states, records, rootState };
}

export function parseSessionChange(message: Record<string, unknown>): SessionChange {
  return {
    type: "sessions.changed",
    workspaceId: string(message.workspaceId),
    sessionId: string(message.sessionId),
    info: message.info === null ? null : parseSessionInfo(record(message.info)),
  };
}

export function parseSessionList(value: unknown): SessionRow[] {
  const { sessions } = record(value);

  if (!Array.isArray(sessions)) {
    throw new AppError("invalid_argument", "Invalid terminal list");
  }

  return sessions.map((value: unknown): SessionRow => {
    const session = record(value);

    return {
      ...parseSessionInfo(session),
      workspaceId: string(session.workspaceId),
      id: string(session.id),
    };
  });
}

function parseSessionInfo(info: Record<string, unknown>): SessionInfo {
  const { state, webStatus } = info;

  if (state !== "running" && state !== "starting") {
    throw new AppError("invalid_argument", "Invalid terminal state");
  }

  if (webStatus !== "available" && webStatus !== "unavailable") {
    throw new AppError("invalid_argument", "Invalid terminal recording status");
  }

  return {
    name: string(info.name, "session name", limits.nameLength),
    state,
    webStatus,
    programStatus: parseProgramSummary(info.programStatus),
  };
}

export function parseWorkspaceEvent(
  type: WorkspaceEvent["type"],
  message: Record<string, unknown>,
): WorkspaceEvent {
  return { type, workspaceId: string(message.workspaceId) };
}

export function parseRequestProgress(message: Record<string, unknown>): FileProgress {
  const { phase, currentPath, completedItems } = message;

  if (
    (phase !== "queued" && phase !== "running") ||
    (currentPath !== undefined && typeof currentPath !== "string") ||
    (completedItems !== undefined && typeof completedItems !== "number")
  ) {
    throw new AppError("invalid_argument", "Invalid request progress");
  }

  return { phase, currentPath, completedItems };
}

export function parseTerminalNotice(message: Record<string, unknown>) {
  const notice = record(message.notice);

  if (
    typeof notice.title !== "string" ||
    typeof notice.body !== "string" ||
    (notice.state !== undefined &&
      notice.state !== "blocked" &&
      notice.state !== "done" &&
      notice.state !== "error")
  ) {
    throw new AppError("invalid_argument", "Invalid terminal report");
  }

  return {
    workspaceId: string(message.workspaceId),
    sessionId: string(message.sessionId),
    name: string(message.name, "session name", limits.nameLength),
    notice: {
      title: notice.title,
      body: notice.body,
      state: notice.state,
    } satisfies TerminalNotice,
  };
}

export function parseReplyError(value: unknown) {
  const error = record(value);
  const code = peerErrorCode(string(error.code));

  if (typeof error.message !== "string") {
    throw new AppError("invalid_argument", "Expected a diagnostic string");
  }

  return new AppError(code, error.message, error.details);
}

export function checkReply(reply: Record<string, unknown>): Reply {
  if (
    typeof reply.outcome !== "string" ||
    !["succeeded", "failed", "partial", "unknown"].includes(reply.outcome)
  ) {
    throw new AppError("invalid_argument", "Invalid reply");
  }

  if (reply.outcome !== "succeeded") {
    parseReplyError(reply.error);
  }

  return reply as unknown as Reply;
}
