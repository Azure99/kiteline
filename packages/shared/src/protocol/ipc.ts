import type {
  ScreenOptions,
  ScreenWait,
  TerminalOperation,
  TerminalEndedResult,
} from "./terminal-observation.js";
import type {
  KitelineError,
  Reply,
  TerminalNotice,
  ProgramReport,
  Metadata,
  Workspace,
  HereLocation,
  HereDirectory,
  Session,
} from "./index.js";
import type { ProgramStatusSummary } from "./program-status.js";
import { peerErrorCode } from "./validation.js";

export const recorderStartupCheckFailed = peerErrorCode("recorder_startup_check_failed");

const recorderShutdownMs: number = 25_000;
const agentKillGraceMs: number = 5_000;

export const recorderShutdown = {
  totalMs: recorderShutdownMs,
  controlCloseMs: 5_000,
  outputDrainMs: 5_000,
  agentForceKillMs: recorderShutdownMs + agentKillGraceMs,
};

export interface LocalMetadata {
  device: { id: string; server: string; connectionId?: string };
  snapshot: Metadata;
}

export interface HereProgram {
  executable: string;
  args: string[];
}

export interface HereRequest {
  "metadata.get": { params: Record<string, never>; result: LocalMetadata };
  "workspaces.add": {
    params: { absolutePath: string; connectionId: string; directoryIdentity: string };
    result: Workspace;
  };
  "sessions.create": {
    params: { workspaceId: string; name?: string; here: HereLocation; program?: HereProgram };
    result: Session;
  };
  "sessions.exitResult": {
    params: { workspaceId: string; sessionId: string };
    result: TerminalEndedResult | null;
  };
}

export type HereLocalClient = <M extends keyof HereRequest>(
  method: M,
  params: HereRequest[M]["params"],
) => Promise<Reply<HereRequest[M]["result"]>>;

export interface HereAgentModule {
  appVersion: string;
  openLocalClient(): Promise<HereLocalClient>;
}

export interface RecorderConfig {
  terminalInputBytes: number;
}
export interface TerminalIdentity {
  socket: string;
  paneId: string;
  windowId: string;
}
export interface CreateTerminal {
  sessionId: string;
  workspaceId: string;
  socket: string;
  workspacePath: string;
  workspaceRoot?: HereDirectory;
  program?: HereProgram;
  shell: string;
  command?: string;
  cols: number;
  rows: number;
  historyLines: number;
}
export interface RecoverTerminal extends TerminalIdentity {
  sessionId: string;
  cols: number;
  rows: number;
  historyLines: number;
}
export type TerminalSource =
  | ({ type: "create" } & CreateTerminal)
  | ({ type: "recover" } & RecoverTerminal);
export type TerminalEvent =
  | { type: "output"; data: Uint8Array }
  | { type: "resize"; cols: number; rows: number };
export type BrowserTerminalInput =
  | { type: "paste"; text: string }
  | { type: "resize"; cols: number; rows: number }
  | { type: "consumed"; bytes: number };
export type TerminalFrame =
  | {
      type: "restore.begin";
      cols: number;
      rows: number;
      historyLines: number;
      snapshotBytes: number;
      encoding?: "gzip";
      historyLimited: boolean;
    }
  | { type: "resize"; cols: number; rows: number }
  | { type: "ready" }
  | { type: "ended"; exitCode: number | null }
  | { type: "error"; code: string; message: string }
  | { type: "input.error"; code: string; message: string; outcome: "failed" | "unknown" };
export type TtyInput = Exclude<BrowserTerminalInput, { type: "paste" }>;
export type TtyFrame = Extract<TerminalFrame, { type: "ended" | "error" }>;
export type InputDecision = "start" | "timeout" | "cancelled";

export type RecorderRequest =
  | ({ id: string; sessionId: string } & TerminalOperation)
  | { type: "activity"; id: string; sessionId: string }
  | {
      type: "snapshot";
      id: string;
      sessionId: string;
      options: ScreenOptions;
    }
  | {
      type: "wait";
      id: string;
      sessionId: string;
      options: ScreenWait;
      deadline: number;
    }
  | ({ id: string } & TerminalSource)
  | { type: "cancelWait"; sessionId: string; requestId: string }
  | { type: "inputDecision"; sessionId: string; requestId: string; decision: InputDecision }
  | { type: "cancelCreate"; id: string; sessionId: string; createId: string }
  | { type: "end"; id: string; sessionId: string }
  | { type: "redraw"; id: string; sessionId: string }
  | {
      type: "attach";
      id: string;
      sessionId: string;
      attachmentId: string;
      history: "retained" | "screen";
    }
  | { type: "input"; sessionId: string; attachmentId: string; dataBase64: string }
  | (BrowserTerminalInput & { sessionId: string; attachmentId: string })
  | { type: "detach"; sessionId: string; attachmentId: string };
export type RecorderMessage =
  | { type: "reply"; reply: Reply }
  | { type: "inputReady"; sessionId: string; requestId: string }
  | {
      type: "program.status";
      sessionId: string;
      summary: ProgramStatusSummary;
      status?: ProgramReport;
    }
  | {
      type: "notice";
      sessionId: string;
      notice: TerminalNotice;
      noticeId: string;
      reportedAt: number;
    }
  | { type: "frame"; sessionId: string; attachmentId: string; frame: TerminalFrame }
  | { type: "bytes"; sessionId: string; attachmentId: string; dataBase64: string }
  | { type: "fault"; sessionId: string; error: KitelineError }
  | { type: "ended"; sessionId: string; result: TerminalEndedResult };

type WithoutId<T> = T extends { id: string } ? Omit<T, "id"> : never;

export type RecorderInput = { sessionId: string } & (TerminalOperation | { type: "redraw" });
export type RecorderCall = Exclude<WithoutId<RecorderRequest>, RecorderInput>;

// Small frames also consume credit for their WebSocket and recorder IPC envelopes.
export function terminalOutputCost(payloadBytes: number) {
  return Math.max(payloadBytes, 128);
}
