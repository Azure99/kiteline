import release from "../version.json" with { type: "json" };
import type { TaskSnapshot } from "./tasks.js";
import {
  AppError,
  errorCodes,
  peerErrorCode,
  record,
  string,
  optionalString,
  integer,
  type ErrorCode,
} from "./validation.js";
import { limits } from "./limits.js";

export { AppError, errorCodes, peerErrorCode, record, string, optionalString, integer, limits };
export type { ErrorCode };

export const appVersion = release.version;
export const terminalProfile = "xterm-c3-unicode15.1";
export const defaultTerminalHistoryLines = 5_000;
export const attachmentDirectoryName: string = ".kiteline-attachments";
export { rpcTraits, isRpcMethod, isWriteRpc, sessionRosterMethods } from "./rpc.js";
export * from "./tasks.js";
export * from "./terminal-observation.js";
export {
  stripBidiControls,
  terminalNoticeTitleBytes,
  terminalNoticeBodyBytes,
} from "./terminal-notice.js";
export * from "./program-status.js";
export * from "./git-status.js";
export type {
  RpcMethod,
  SessionRosterMethod,
  RpcParams,
  RpcResult,
  RpcReply,
  RpcArguments,
  GitWriteMethod,
  GitWriteArguments,
} from "./rpc.js";

export const controlCloseCodes = {
  connectionReplaced: 4001,
  accessRevoked: 4003,
} as const;

export type Outcome = "succeeded" | "failed" | "partial" | "unknown";
export interface KitelineError {
  code: AppError["code"];
  message: string;
  details?: unknown;
}
export type Reply<T = unknown, E = unknown> =
  | { id: string; outcome: "succeeded"; result: T }
  | { id: string; outcome: "failed" | "partial" | "unknown"; error: KitelineError; result?: E };
export interface Workspace {
  id: string;
  name: string;
  path: string;
}
export interface TerminalActivity {
  lastInputAt?: number;
  lastOutputAt?: number;
  activityUnavailable?: true;
}

export interface TerminalReport {
  reportId: string;
  receivedAt: number;
  state: "blocked" | "error" | "done" | "notice" | "working";
  title: string;
  body: string;
  programId?: string;
  app?: string;
  kind?: import("./program-status.js").ProgramStatusKind;
}

export interface ProgramReport extends TerminalReport {
  state: Exclude<TerminalReport["state"], "notice">;
  programId: string;
}

export interface EndedSession extends TerminalActivity {
  id: string;
  workspaceId: string;
  name: string;
  endedAt: number;
  explicit: boolean;
  exitCode: number | null;
  status?: ProgramReport;
  lastNotice?: TerminalReport;
  pendingNotice?: TerminalReport;
}

export interface Session extends TerminalActivity {
  id: string;
  workspaceId: string;
  name: string;
  createdAt: string;
  historyLines: number;
  state: "starting" | "running";
  webStatus: "available" | "unavailable";
  webReason?: string;
  programStatus?: import("./program-status.js").ProgramStatusSummary;
  status?: ProgramReport;
  pendingNotice?: TerminalReport;
  lastNotice?: TerminalReport;
}
export type SessionInfo = Pick<
  Session,
  "name" | "state" | "webStatus" | "programStatus" | "status" | "pendingNotice"
> & {
  reminder?: Exclude<TerminalReport["state"], "working">;
  viewed?: "seen" | "visited";
  programVisited?: true;
};

export type SessionRow = SessionInfo & Pick<Session, "id" | "workspaceId">;

export interface SessionChange {
  type: "sessions.changed";
  workspaceId: string;
  sessionId: string;
  info: SessionInfo | null;
  ended?: EndedSession;
}

export interface SessionRoster {
  epoch: string;
  revision: number;
  sessions?: (SessionRow & { revision: number })[];
  ended?: EndedSession[];
  stale?: true;
}

export interface TerminalMeta {
  terminalInputBytes: number;
}
export const shortcutIcons = [
  "terminal",
  "sparkles",
  "code",
  "bot",
  "rocket",
  "wrench",
  "search",
  "play",
] as const;
export type ShortcutIcon = (typeof shortcutIcons)[number];
export interface Shortcut {
  id: string;
  name: string;
  command: string;
  icon?: ShortcutIcon;
}
export interface Metadata {
  schemaVersion: 1;
  revision: number;
  workspaces: Workspace[];
  shortcuts: Shortcut[];
  settings: { historyLines: number };
}
export interface Device {
  id: string;
  name: string;
  status: "online" | "offline";
  lastSeenAt: string | null;
  snapshot?: Metadata;
  roster?: SessionRoster;
  editorBytes?: number;
  environment?: AgentEnvironment;
  release?: { agentVersion: string | null; serverVersion: string; observedAt: string };
}
export interface AgentEnvironment {
  os: "linux" | "windows" | "macos";
  homePath: string;
  rootPaths: string[];
  dataDir: string;
}
export interface Entry {
  name: string;
  path: string | null;
  version?: string;
  kind: "file" | "directory" | "symlink" | "other";
  size?: number;
  mtime?: string;
  linkTarget?: string;
  unavailableReason?: "invalid_utf8" | "unsupported_reparse_point" | "unavailable_metadata";
}
export interface Page<T> {
  items: T[];
  nextCursor?: string;
  truncated: boolean;
}
export interface DirectoryListing {
  path: string;
  parentPath?: string;
  entries: Page<Entry>;
}
export interface FileListing {
  path: string;
  resolvedPath: string;
  entries: Page<Entry>;
}
export interface FileInspection {
  entry: Entry;
  targetVersion: string;
  suggestedName?: string;
}
export interface SearchMatch {
  path: string;
  line?: number;
  // First match's zero-based UTF-8 byte offset within ripgrep's raw LF-delimited line.
  byteColumn?: number;
  text?: string;
  ranges?: [number, number][];
  truncated?: boolean;
}
export interface SearchResult {
  matches: SearchMatch[];
  truncated: boolean;
}
export interface PathError {
  path: string;
  error: KitelineError;
}
export interface Repo {
  id: string;
  path: string;
  rootPath: string;
  gitDir: string;
  commonDir: string;
  linked: boolean;
  available: boolean;
}
export interface RepoDiscovery {
  repos: Repo[];
  complete: boolean;
  scanCursor?: string;
  issues: PathError[];
}
export interface HeadIdentity {
  symbolicRef: string | null;
  oid: string | null;
}
export type GitType = "file" | "symlink" | "gitlink" | "absent" | "directory" | "other";
export type GitPath =
  | { path: string; oldPath?: string; pathError?: never }
  | { path?: never; oldPath?: never; pathError: string };
export type GitEntry = GitPath & {
  types: {
    head?: GitType;
    index?: GitType;
    worktree: GitType;
    base?: GitType;
    ours?: GitType;
    theirs?: GitType;
  };
  indexStatus: string;
  worktreeStatus: string;
  stageToken?: string;
  unstageToken?: string;
  conflict: boolean;
  submodule?: { commitChanged: boolean; trackedDirty: boolean; untrackedDirty: boolean };
};
export interface GitStatus {
  head: HeadIdentity;
  branch?: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  entries: GitEntry[];
  offset: number;
  nextOffset?: number;
  totalCount: number;
  listToken: string;
  stagedCount: number;
  hasConflicts: boolean;
  indexToken?: string;
  operation?: GitOperation;
  truncated: boolean;
}
export interface GitOperation {
  kind: "merge" | "rebase" | "am" | "cherry-pick" | "revert" | "unknown";
  token?: string;
  canContinue: boolean;
  canAbort: boolean;
  reason?: string;
  blocked?: "conflicts";
}

export interface ListeningPorts {
  ports: number[];
  truncated: boolean;
}
export interface DiffSummary {
  path: string;
  oldPath?: string;
  status: string;
  binary: boolean;
  oldMode?: string;
  newMode?: string;
}
export interface GitDiff {
  patch: string;
  summary: DiffSummary;
  truncated: boolean;
}
export type DiscardScope = "worktree" | "all";
export interface GitReview {
  paths: string[];
  summary: { path: string; action: "restore" | "delete" }[];
  reviewToken: string;
}
export interface Commit {
  oid: string;
  parents: string[];
  author: string;
  time: string;
  subject: string;
}
export interface GitHistory {
  commits: Commit[];
  anchorOid?: string;
  nextOffset?: number;
}
export type CommitFile = GitPath & {
  status: string;
  binary: boolean;
  additions?: number;
  deletions?: number;
};
export interface CommitFiles {
  files: CommitFile[];
  parentOid?: string;
  nextOffset?: number;
}
export interface GitComparisonBase {
  ref: string;
  name: string;
}
export type GitComparisonFile = GitPath & { status: string };
export interface GitComparison {
  bases: GitComparisonBase[];
  basesTruncated: boolean;
  defaultBaseRef?: string;
  baseRef?: string;
  mergeBaseOid?: string;
  files: GitComparisonFile[];
  listToken?: string;
  nextOffset?: number;
}
export interface Branch {
  name: string;
  oid: string;
  current: boolean;
  worktreePath?: string;
}
export interface FileItemResult {
  path: string;
  targetPath?: string;
  outcome: Outcome;
  error?: KitelineError;
}

export interface FileSource {
  path: string;
  version: string;
}

export interface CopyTarget {
  targetPath: string;
  collision: "error" | "replace";
  expectedTargetVersion?: string;
}

export interface CopyItem extends CopyTarget {
  source: FileSource;
}

export interface FileProgress {
  phase: "queued" | "running";
  currentPath?: string;
  completedItems?: number;
}

export type WatchTarget =
  | { workspaceId: string; repoId: string; path?: string }
  | { workspaceId: string; repoId?: undefined; path: string };

export type BrowserWatchTarget = WatchTarget & { deviceId: string };

export function parseWatchTarget(value: unknown): WatchTarget {
  const target = record(value);
  const workspaceId: string = string(target.workspaceId);
  const repoId: string | undefined = optionalString(target.repoId);

  if (repoId === undefined) {
    return { workspaceId, path: string(target.path, "path") };
  }

  return { workspaceId, repoId, path: optionalString(target.path) };
}

export type WorkspaceEvent = { type: "workspace.changed"; workspaceId: string };

export interface TerminalNotice {
  programId?: string;
  app?: string;
  title: string;
  body: string;
  state?: "blocked" | "done" | "error";
}
export function retainsNotice(notice: TerminalNotice) {
  return notice.state !== "done" && notice.state !== "error";
}

export function noticeReport(
  event: Extract<AgentEvent, { type: "terminal.notice" }>,
): TerminalReport {
  const { noticeId, reportedAt, notice } = event;

  return {
    ...notice,
    reportId: noticeId,
    receivedAt: reportedAt,
    state: notice.state ?? "notice",
  };
}

export function terminalReminderIds(session: Pick<Session, "status" | "pendingNotice">): string[] {
  const ids: string[] = [];
  const { status, pendingNotice } = session;

  if (status && status.state !== "working") {
    ids.push(status.reportId);
  }

  if (pendingNotice) {
    ids.push(pendingNotice.reportId);
  }

  return ids;
}

export type AgentEvent =
  | SessionChange
  | WorkspaceEvent
  | ({ type: "request.progress"; id: string } & FileProgress)
  | {
      type: "terminal.notice";
      noticeId: string;
      reportedAt: number;
      workspaceId: string;
      sessionId: string;
      name: string;
      notice: TerminalNotice;
    };
export type FileReadPurpose = "open" | "text" | "image" | "download";
export interface HereDirectory {
  path: string;
  identity: string;
}

export interface HereWorkspace {
  connectionId: string;
  workspaceIdentity: string;
}

export interface HereLocation extends HereWorkspace {
  directory: HereDirectory;
}

export interface ChannelParams {
  "terminal.attach": {
    workspaceId: string;
    sessionId: string;
  } & (
    | { mode?: "web"; history?: "retained" | "screen" }
    | { mode: "tty"; cols: number; rows: number; term: string; here?: HereWorkspace }
  );
  "file.read": { workspaceId: string; path: string; purpose: FileReadPurpose };
  "file.write": {
    workspaceId: string;
    size: number;
  } & (
    | { purpose: "save"; path: string; createOnly: boolean; expectedRevision?: string }
    | { purpose: "upload"; path: string; createOnly: boolean; expectedTargetVersion?: string }
    | { purpose: "attachment"; name: string }
  );
  "http.proxy": { port: number };
}
export type ChannelKind = keyof ChannelParams;
export type FileWritePurpose = ChannelParams["file.write"]["purpose"];
export type AgentControlMessage =
  | AgentEvent
  | { type: "sessions.ready" }
  | { type: "hello"; snapshot: Metadata; editorBytes: number; environment: AgentEnvironment }
  | { type: "metadata.snapshot"; snapshot: Metadata }
  | ({ type: "tasks.snapshot" } & TaskSnapshot)
  | { type: "rpc.result"; reply: Reply };
export type ServerControlMessage =
  | { type: "welcome"; connectionId: string; serverVersion: string }
  | { type: "watch.set"; targets: WatchTarget[] }
  | { type: "rpc.request"; id: string; method: string; params: Record<string, unknown> }
  | { type: "rpc.cancel"; id: string }
  | {
      type: "channel.open";
      channelId: string;
      connectionId: string;
      kind: ChannelKind;
      params: Record<string, unknown>;
    }
  | { type: "channel.cancel"; channelId: string };
export type BrowserControlMessage =
  | { type: "ping" }
  | { type: "notices.sync" }
  | {
      type: "watch.set";
      targets: BrowserWatchTarget[];
    };
export type BrowserEvent =
  | { type: "pong" }
  | { type: "devices.changed"; devices: Device[] }
  | { type: "tasks.changed"; deviceId: string }
  | (SessionChange & { deviceId: string; revision: number })
  | (Exclude<AgentEvent, SessionChange | { type: "terminal.notice" }> & { deviceId: string })
  | (Extract<AgentEvent, { type: "terminal.notice" }> & {
      deviceId: string;
      receivedAt: number;
    })
  | { type: "notices.reset" }
  | {
      type: "notice.cleared";
      deviceId: string;
      workspaceId: string;
      sessionId: string;
      noticeId: string;
    }
  | {
      type: "channel.failed";
      channelId: string;
      deviceId: string;
      workspaceId: string;
      path: string;
      purpose: FileReadPurpose;
      error: KitelineError;
      outcome: "failed";
    };
export function reportKey(
  source: Pick<
    Extract<BrowserEvent, { type: "terminal.notice" }>,
    "deviceId" | "workspaceId" | "sessionId"
  >,
) {
  return JSON.stringify([source.deviceId, source.workspaceId, source.sessionId]);
}

export interface TextFormat {
  bom: boolean;
  lineEnding: "lf" | "crlf";
  mixedLineEndings?: boolean;
}
export interface FileMeta {
  size: number;
  contentType: string;
  filename: string;
  targetPath?: string;
  revision?: string;
  resolvedPath?: string;
  mode?: number;
  bom?: boolean;
  lineEnding?: TextFormat["lineEnding"];
  mixedLineEndings?: boolean;
  width?: number;
  height?: number;
}
export interface FileTarget {
  deviceId: string;
  workspaceId: string;
  path: string;
}
export interface UploadedFile {
  path: string;
  size: number;
}
export interface SavedFile extends UploadedFile {
  revision: string;
}
export interface ChannelReady<T = TerminalMeta | FileMeta> {
  channelId: string;
  meta: T;
}

export class OperationError extends AppError {
  static from(reason: KitelineError, outcome: OperationError["outcome"], result?: unknown) {
    return new OperationError(reason.code, reason.message, outcome, result, reason.details);
  }

  constructor(
    code: AppError["code"],
    message: string,
    public outcome: "failed" | "partial" | "unknown",
    public result?: unknown,
    details?: unknown,
  ) {
    super(code, message, details);
  }
}
export function errorReply(id: string, error: unknown): Exclude<Reply, { outcome: "succeeded" }> {
  return {
    id,
    outcome: error instanceof OperationError ? error.outcome : "failed",
    error: asError(error),
    ...(error instanceof OperationError && error.result !== undefined
      ? { result: error.result }
      : {}),
  };
}

export function asError(error: unknown): KitelineError {
  if (error instanceof AppError) {
    return { code: error.code, message: error.message, details: error.details };
  }

  const code = (error as { code?: string })?.code;

  const mapped: Record<string, ErrorCode> = {
    ENOENT: "not_found",
    EEXIST: "conflict",
    EACCES: "permission_denied",
    EPERM: "permission_denied",
    ABORT_ERR: "cancelled",
  };

  return {
    code: (code && mapped[code]) || "io_error",
    message: error instanceof Error ? error.message : String(error),
  };
}

export function checkUnicode(value: string, field: string): void {
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;

    if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
      throw new AppError("invalid_argument", `${field} must contain valid Unicode`);
    }
  }
}

export function checkEntryName(value: unknown, os: AgentEnvironment["os"] | undefined): string {
  const name = string(value, "name");

  if (name.includes("/") || name === "." || name === "..") {
    throw new AppError("invalid_argument", "Enter a single file or directory name");
  }

  checkUnicode(name, "Path or name");
  if (os === "windows") {
    windowsName(name);
  }

  return name;
}

function windowsName(value: string) {
  if (
    /[<>:"/\\|?*]/.test(value) ||
    [...value].some((character) => character.charCodeAt(0) < 32) ||
    /[. ]$/.test(value) ||
    /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3]) *(?:\.|$)/i.test(
      value,
    )
  ) {
    throw new AppError("invalid_argument", "This name is not a regular Windows file name");
  }
}

export function absolutePath(value: unknown, os: AgentEnvironment["os"]) {
  const path = string(value, "absolute path");

  checkUnicode(path, "Path or name");
  if (os !== "windows") {
    if (!path.startsWith("/")) {
      throw new AppError("invalid_argument", "An absolute directory path is required");
    }
  } else {
    const root =
      /^(?:[a-z]:[/\\]|[/\\]{2}(?![.?][/\\])[^/\\:?*|<>]+[/\\]([^/\\:?*|<>]+)(?:[/\\]|$))/i.exec(
        path,
      );

    if (!root || [...path].some((character) => character.charCodeAt(0) < 32)) {
      throw new AppError("invalid_argument", "A full Windows drive or UNC path is required");
    }

    if (root[1] && /[. ]$/.test(root[1])) {
      throw new AppError("invalid_argument", "Invalid Windows share name");
    }

    for (const part of path.slice(root[0].length).split(/[/\\]/)) {
      if (part && part !== "." && part !== "..") {
        windowsName(part);
      }
    }
  }

  return path;
}

export function checkEnvironment(value: unknown): AgentEnvironment {
  const input = record(value);

  if (input.os !== "linux" && input.os !== "windows" && input.os !== "macos") {
    throw new AppError("invalid_argument", "Unsupported agent operating system");
  }

  if (!Array.isArray(input.rootPaths) || !input.rootPaths.length) {
    throw new AppError("invalid_argument", "Device root paths are required");
  }

  const os = input.os;

  return {
    os,
    homePath: absolutePath(input.homePath, os),
    rootPaths: input.rootPaths.map((path) => absolutePath(path, os)),
    dataDir: absolutePath(input.dataDir, os),
  };
}

export function checkShortcutIcon(value: unknown): ShortcutIcon | undefined {
  if (value === undefined) {
    return undefined;
  }

  const icon = shortcutIcons.find((item) => item === value);

  if (!icon) {
    throw new AppError("invalid_argument", "Invalid shortcut icon");
  }

  return icon;
}

export function checkMetadata(value: unknown): Metadata {
  const data = record(value);

  if (
    data.schemaVersion !== 1 ||
    !Array.isArray(data.workspaces) ||
    !Array.isArray(data.shortcuts)
  ) {
    throw new AppError("unsupported", "Invalid metadata schema");
  }

  integer(data.revision, "revision", 0, Number.MAX_SAFE_INTEGER);
  for (const item of data.workspaces) {
    const w = record(item);

    string(w.id, "workspace id", 128);
    string(w.name, "workspace name", limits.nameLength);
    string(w.path, "workspace path");
  }

  for (const item of data.shortcuts) {
    const s = record(item);

    string(s.id, "shortcut id", 128);
    string(s.name, "shortcut name", limits.nameLength);
    string(s.command, "command", limits.shortcutCommandLength);
    checkShortcutIcon(s.icon);
  }

  integer(record(data.settings).historyLines, "historyLines", 0, limits.terminalHistoryLines);

  return data as unknown as Metadata;
}

export interface CliCredential {
  id: string;
  name: string;
  deviceIds: string[];
  expiresAt: string | null;
}
