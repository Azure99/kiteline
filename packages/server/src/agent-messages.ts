import {
  AppError,
  checkEnvironment,
  checkMetadata,
  isGitWriteMethod,
  integer,
  limits,
  optionalString,
  terminalNoticeTitleBytes,
  terminalNoticeBodyBytes,
  type TerminalReport,
  type AgentEvent,
  peerErrorCode,
  record,
  string,
  type FileProgress,
  type Reply,
  type ProgramStatusSummary,
  type SessionChange,
  type SessionInfo,
  type Session,
  type TerminalActivity,
  type EndedSession,
  parseProgramStates,
  programStatusRecordLimit,
  type TerminalNotice,
  type WorkspaceEvent,
} from "@kiteline/shared/protocol";
import { serverLimits } from "./limits.js";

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

  return { states, records };
}

function parseActivity(source: Record<string, unknown>): TerminalActivity {
  if (source.activityUnavailable === true) {
    return { activityUnavailable: true };
  }

  const timestamp = (value: unknown): number | undefined =>
    value === undefined ? undefined : integer(value, "activity time", 0, Number.MAX_SAFE_INTEGER);

  return {
    lastInputAt: timestamp(source.lastInputAt),
    lastOutputAt: timestamp(source.lastOutputAt),
  };
}

function parseEndedSession(value: unknown): EndedSession {
  const session = record(value);

  if (typeof session.explicit !== "boolean") {
    throw new AppError("invalid_argument", "Invalid terminal exit type");
  }

  const lastNotice = parseTerminalReport(session.lastNotice);

  if (lastNotice && lastNotice.state !== "notice") {
    throw new AppError("invalid_argument", "Expected an ordinary notification");
  }

  return {
    id: string(session.id),
    workspaceId: string(session.workspaceId),
    name: string(session.name, "session name", limits.nameLength),
    endedAt: integer(session.endedAt, "endedAt", 0, Number.MAX_SAFE_INTEGER),
    explicit: session.explicit,
    exitCode:
      session.exitCode === null ? null : integer(session.exitCode, "exitCode", 0, 0xffffffff),
    status: parseProgramReport(session.status),
    lastNotice,
    ...parseActivity(session),
  };
}

export function parseSessionChange(message: Record<string, unknown>): SessionChange {
  const workspaceId = string(message.workspaceId);
  const sessionId = string(message.sessionId);
  const info = message.info === null ? null : parseSessionInfo(record(message.info));
  const ended = message.ended === undefined ? undefined : parseEndedSession(message.ended);

  if (ended && (info || ended.workspaceId !== workspaceId || ended.id !== sessionId)) {
    throw new AppError("invalid_argument", "Conflicting terminal identities");
  }

  return { type: "sessions.changed", workspaceId, sessionId, info, ended };
}

export function parseSessionList(value: unknown): { sessions: Session[]; ended: EndedSession[] } {
  const { sessions, ended } = record(value);

  if (!Array.isArray(sessions) || !Array.isArray(ended)) {
    throw new AppError("invalid_argument", "Invalid terminal list");
  }

  const registered: Session[] = sessions.map((value: unknown): Session => {
    const session = record(value);

    return {
      ...parseSessionInfo(session),
      ...parseActivity(session),
      workspaceId: string(session.workspaceId),
      id: string(session.id),
      createdAt: string(session.createdAt),
      historyLines: integer(session.historyLines, "historyLines", 0, limits.terminalHistoryLines),
      webReason: optionalString(session.webReason, "webReason", limits.controlMessageBytes),
    };
  });

  return { sessions: registered, ended: ended.map(parseEndedSession) };
}

function parseSessionInfo(info: Record<string, unknown>): SessionInfo {
  const { state, webStatus } = info;

  if (state !== "running" && state !== "starting" && state !== "ended") {
    throw new AppError("invalid_argument", "Invalid terminal state");
  }

  if (webStatus !== "available" && webStatus !== "unavailable") {
    throw new AppError("invalid_argument", "Invalid terminal recording status");
  }

  if (state === "ended" && webStatus === "available") {
    throw new AppError("invalid_argument", "An ended terminal cannot accept recording connections");
  }

  return {
    name: string(info.name, "session name", limits.nameLength),
    state,
    webStatus,
    programStatus: parseProgramSummary(info.programStatus),
    status: parseProgramReport(info.status),
  };
}

function parseProgramReport(value: unknown): SessionInfo["status"] {
  const report = parseTerminalReport(value);

  if (!report) {
    return;
  }

  const { state, programId } = report;

  if (state === "notice" || programId === undefined) {
    throw new AppError("invalid_argument", "Expected a program report");
  }

  return { ...report, state, programId };
}

export function parseWorkspaceEvent(
  type: WorkspaceEvent["type"],
  message: Record<string, unknown>,
): WorkspaceEvent {
  return { type, workspaceId: string(message.workspaceId) };
}

export function parseRequestProgress(message: Record<string, unknown>): FileProgress {
  const { phase, currentPath, completedItems, waitingFor } = message;

  if (
    (phase !== "queued" && phase !== "running") ||
    (waitingFor !== undefined && !isGitWriteMethod(waitingFor)) ||
    (currentPath !== undefined && typeof currentPath !== "string") ||
    (completedItems !== undefined && typeof completedItems !== "number")
  ) {
    throw new AppError("invalid_argument", "Invalid request progress");
  }

  return { phase, currentPath, completedItems, waitingFor };
}

function parseProgramId(value: unknown): string | undefined {
  return value === "" ? "" : optionalString(value, "programId", 128);
}

function parseTerminalReport(value: unknown): TerminalReport | undefined {
  if (value === undefined) {
    return;
  }

  const report = record(value);
  const { state, title, body, kind } = report;

  if (
    state !== "blocked" &&
    state !== "done" &&
    state !== "error" &&
    state !== "working" &&
    state !== "notice"
  ) {
    throw new AppError("invalid_argument", "Invalid terminal report state");
  }

  if (kind !== undefined && kind !== "permission" && kind !== "question" && kind !== "auth") {
    throw new AppError("invalid_argument", "Invalid terminal report kind");
  }

  if (typeof title !== "string" || Buffer.byteLength(title) > terminalNoticeTitleBytes) {
    throw new AppError("invalid_argument", "Invalid terminal report title");
  }

  if (typeof body !== "string" || Buffer.byteLength(body) > terminalNoticeBodyBytes) {
    throw new AppError("invalid_argument", "Invalid terminal report body");
  }

  return {
    reportId: string(report.reportId, "reportId", serverLimits.reportIdLength),
    receivedAt: integer(report.receivedAt, "receivedAt", 0, Number.MAX_SAFE_INTEGER),
    state,
    title,
    body,
    programId: parseProgramId(report.programId),
    app: optionalString(report.app, "app", 32),
    kind,
  };
}

export function parseTerminalNotice(
  message: Record<string, unknown>,
): Extract<AgentEvent, { type: "terminal.notice" }> {
  const notice = record(message.notice);

  if (
    typeof notice.title !== "string" ||
    typeof notice.body !== "string" ||
    (notice.state !== undefined && notice.state !== "done" && notice.state !== "error")
  ) {
    throw new AppError("invalid_argument", "Invalid terminal report");
  }

  return {
    type: "terminal.notice",
    workspaceId: string(message.workspaceId),
    sessionId: string(message.sessionId),
    name: string(message.name, "session name", limits.nameLength),
    noticeId: string(message.noticeId, "noticeId", serverLimits.reportIdLength),
    reportedAt: integer(message.reportedAt, "reportedAt", 0, Number.MAX_SAFE_INTEGER),
    notice: {
      title: notice.title,
      body: notice.body,
      state: notice.state,
      programId: parseProgramId(notice.programId),
      app: optionalString(notice.app, "app", 32),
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
