import { agentLimits } from "../limits.js";
import { recorderStartupCheckFailed } from "@kiteline/shared/protocol/ipc";
import { randomBytes } from "node:crypto";
import { access, rm } from "node:fs/promises";
import {
  constants,
  closeSync,
  openSync,
  existsSync,
  lstatSync,
  mkdirSync,
  type Stats,
} from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  AppError,
  OperationError,
  asError,
  defaultTerminalOperationTimeoutMs,
  defaultTerminalWaitTimeoutMs,
  limits,
  noticeReport,
  parseInputPosition,
  parseScreenWait,
  parseSessionInput,
  parseScreenOptions,
  parseTerminalCols,
  parseTerminalRows,
  parseTerminalTimeoutMs,
  string,
  type Session,
  type HereLocation,
  type HereWorkspace,
  type HereDirectory,
  type EndedSession,
  type TerminalActivity,
  type AgentEvent,
  type KitelineError,
  type Reply,
  type RpcResult,
  type TerminalEndedResult,
  type ScreenOptions,
  type SnapshotResult,
  type ScreenWaitResult,
} from "@kiteline/shared/protocol";
import type {
  CreateTerminal,
  HereProgram,
  RecorderMessage,
  TerminalIdentity,
} from "@kiteline/shared/protocol/ipc";
import {
  killTerminalServer,
  workspaceIdentity,
  writePendingTerminalConfig,
  readPaneLife,
  sessionFiles,
  tmux,
  tmuxServerMissing,
} from "@kiteline/shared/terminal/node";
import { startTerminalServer } from "@kiteline/shared/terminal/windows";
import type { AgentConfig } from "../config.js";
import type { MetadataStore } from "../metadata.js";
import { Recorder, type Creation, type ReplyObserver } from "./recorder.js";
import { sessionIdBytes } from "./paths.js";
import { checkHereDirectory, checkHereLocation, resolveHereExecutable } from "./here.js";

const retainedEndedSessions = 64;
const tmuxClientExitGraceMs: number = 250;
const listActivityTimeoutMs: number = 1_000;

interface Managed {
  session: Session;
  socket: string;
  workspaceIdentity: string;
  workspace?: number;
  creation?: Promise<Session>;
  paneStartup: PaneStartup;
  createRequest?: Creation;
  server?: Awaited<ReturnType<typeof startTerminalServer>>;
  cleanup?: { confirmationFailed: AbortSignal; outcome: Promise<EndOutcome> };
  recovery?: Promise<void>;
  ending?: boolean;
  program: ProgramState;
  lastNotice?: Session["lastNotice"];
  recordingInterrupted: AbortController;
}

type PaneStartup =
  | { kind: "not-started"; lateReason?: string }
  | { kind: "pending" }
  | { kind: "unclaimed-config" }
  | { kind: "possibly-started" }
  | { kind: "rejected"; lateReason?: string };

function advancePaneStartup(item: Managed, next: PaneStartup): boolean {
  switch (item.paneStartup.kind) {
    case "not-started":
      if (next.kind !== "pending") {
        return false;
      }

      break;
    case "pending":
      break;
    case "unclaimed-config":
      if (next.kind !== "not-started" && next.kind !== "possibly-started") {
        return false;
      }

      break;
    case "possibly-started":
      // A late rejection cannot revoke a live session already published after a timeout.
      if (next.kind !== "rejected" || item.session.state === "running") {
        return false;
      }

      break;
    case "rejected":
      return false;
  }

  item.paneStartup = next;

  return true;
}

type ProgramState =
  | {
      status: "awaiting-end";
      settled: Promise<TerminalEndedResult>;
      resolve: (result: TerminalEndedResult) => void;
    }
  | { status: "ended"; result: TerminalEndedResult; endedAt: number };

type EndOutcome =
  | { kind: "unconfirmed"; error: unknown }
  | { kind: "retained"; error: AppError }
  | { kind: "released"; error?: unknown };

function creationErrorAfterCleanup(
  { paneStartup, session }: Managed,
  creationFailure: KitelineError,
  cleanup: EndOutcome,
): OperationError {
  const failure: KitelineError = { ...creationFailure };

  if (failure.code === recorderStartupCheckFailed) {
    failure.code = "unsupported";
  }

  if (paneStartup.kind === "rejected" && paneStartup.lateReason !== undefined) {
    failure.message += `; terminal startup rejected: ${paneStartup.lateReason}`;
  } else if (paneStartup.kind === "not-started" && paneStartup.lateReason !== undefined) {
    failure.message += `; recorder failed before launch: ${paneStartup.lateReason}`;
  }

  if ("error" in cleanup) {
    failure.message += `; terminal cleanup failed: ${asError(cleanup.error).message}`;
  }

  if (paneStartup.kind === "not-started") {
    return OperationError.from(failure, "failed");
  }

  return OperationError.from(failure, "unknown", { sessionId: session.id });
}

type TerminationEvidence = Pick<TerminalEndedResult, "exitCode" | "explicit">;

interface TerminalTermination {
  confirmed: Promise<TerminationEvidence>;
  closed: Promise<void>;
}

interface SessionTarget {
  workspaceId: string;
  sessionId: string;
}

interface RegisteredCreation {
  item: Managed;
  terminal: CreateTerminal;
}

interface CreateSession {
  workspaceId: string;
  name?: string;
  shortcutId?: string;
  command?: string;
  here?: HereLocation;
  program?: HereProgram;
}

interface SessionEvents {
  changed(session: Session | (SessionTarget & { ended?: EndedSession })): void;
  frame(message: RecorderMessage): void;
  recorderExited(reason: string): void;
  notice(message: Extract<AgentEvent, { type: "terminal.notice" }>): void;
}

type TerminalFacts =
  | { kind: "missing" }
  | {
      kind: "pane";
      identity: TerminalIdentity;
      alive: boolean;
      cols: number;
      rows: number;
      exitCode: number | null;
    };

interface RemovalEvidence {
  reason?: "end" | "startup-failed";
  recorderEnded?: TerminalEndedResult;
  pane?: TerminalFacts;
}

function listedSession({ session, program }: Managed): Session {
  // The registration still reserves a slot until tmux cleanup succeeds.
  if (program.status === "ended") {
    return {
      ...session,
      state: "ended",
      webStatus: "unavailable",
      programStatus: undefined,
      status: undefined,
    };
  }

  return session;
}

function missingSession(): AppError {
  return new AppError("not_found", "Terminal session does not exist");
}

function waitFor<T>(operation: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);

    if (signal.aborted) {
      reject(signal.reason);

      return;
    }

    signal.addEventListener("abort", abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export class Sessions {
  readonly recorder: Recorder;
  private records = new Map<string, Managed>();
  private ended = new Map<string, { summary: EndedSession; result: TerminalEndedResult }>();
  private jobs = new Set<Promise<unknown>>();
  private readonly directoryRemovals = new Set<Promise<void>>();
  private closing = false;
  private checking = false;
  private lifeTimer: NodeJS.Timeout;
  constructor(
    private config: AgentConfig,
    private metadata: MetadataStore,
    private readonly events: SessionEvents,
  ) {
    this.recorder = new Recorder(
      { terminalInputBytes: config.limits.terminalInputBytes },
      {
        message: (message) => this.message(message),
        exit: (reason) => {
          for (const item of this.records.values()) {
            // A newly registered creation may still be waiting for a replacement recorder.
            if (
              item.paneStartup.kind !== "possibly-started" &&
              item.paneStartup.kind !== "rejected"
            ) {
              continue;
            }

            this.recordingFailed(item, item.session.webReason ?? reason);
          }

          // Displays can still be waiting for their final frames after removal from records.
          this.events.recorderExited(reason);
        },
      },
    );

    this.lifeTimer = setInterval(() => {
      void this.track(this.checkUnavailable()).catch(console.error);
    }, 2000);

    this.lifeTimer.unref();
  }

  list(workspaceId?: string): { sessions: Session[]; ended: EndedSession[] } {
    const inWorkspace = (session: Session | EndedSession): boolean =>
      workspaceId === undefined || session.workspaceId === workspaceId;

    return {
      sessions: [...this.records.values()].map(listedSession).filter(inWorkspace),
      ended: [...this.ended.values()].map((item) => item.summary).filter(inWorkspace),
    };
  }

  async listWithActivity(workspaceId?: string): Promise<RpcResult<"sessions.list">> {
    const activity: Map<string, TerminalActivity> = new Map();

    const readActivity = async (session: Session): Promise<void> => {
      if (session.state !== "running" || session.webStatus !== "available") {
        return;
      }

      const times: TerminalActivity = await this.activity({
        workspaceId: session.workspaceId,
        sessionId: session.id,
      });

      activity.set(session.id, times);
    };

    // Keep the recorder's ordered replies intact even when a pane misses the list deadline.
    const readings: Promise<void>[] = this.list(workspaceId).sessions.map(readActivity);

    await Promise.race([
      Promise.allSettled(readings),
      delay(listActivityTimeoutMs, undefined, { ref: false }),
    ]);

    const { sessions, ended } = this.list(workspaceId);

    return {
      sessions: sessions.map(
        (session: Session): Session => ({
          ...session,
          ...(activity.get(session.id) ?? { activityUnavailable: true }),
          lastNotice: this.records.get(session.id)?.lastNotice,
        }),
      ),
      ended,
    };
  }

  private get(
    { sessionId, workspaceId }: { sessionId: string; workspaceId?: string },
    access: "operate" | "include-ended" = "operate",
  ): Managed {
    const item: Managed | undefined = this.records.get(sessionId);

    if (!item || (workspaceId && item.session.workspaceId !== workspaceId)) {
      throw missingSession();
    }

    if (access === "operate" && item.program.status === "ended") {
      throw new AppError("busy", "The terminal program has ended and cleanup is pending");
    }

    return item;
  }

  private recording(target: SessionTarget) {
    const item: Managed = this.get(target);

    if (item.session.webStatus !== "available" || item.ending) {
      throw new AppError("recording_unavailable", "Terminal recording is unavailable");
    }

    return item.session;
  }

  private recordingForRpc(params: Record<string, unknown>) {
    return this.recording({
      sessionId: string(params.sessionId),
      workspaceId: string(params.workspaceId),
    });
  }

  private observationTarget(
    params: Record<string, unknown>,
    source: "recording" | "program" = "recording",
  ): Managed | TerminalEndedResult {
    const target = { workspaceId: string(params.workspaceId), sessionId: string(params.sessionId) };
    const retained = this.ended.get(target.sessionId);

    if (retained?.summary.workspaceId === target.workspaceId) {
      return retained.result;
    }

    const item: Managed = this.get(target, "include-ended");

    if (item.program.status === "ended") {
      return item.program.result;
    }

    if (source === "recording" && !item.cleanup) {
      this.recording(target);
    }

    return item;
  }

  private projectEnded(result: TerminalEndedResult, options: ScreenOptions): TerminalEndedResult {
    if (options.attrs || !result.snapshot) {
      return result;
    }

    return {
      ...result,
      snapshot: {
        ...result.snapshot,
        screen: result.snapshot.screen.map(({ text, wrapped }) => ({ text, wrapped })),
      },
    };
  }

  private settleEnd(item: Managed, result: TerminalEndedResult): void {
    if (item.program.status === "ended") {
      return;
    }

    const waiting: ProgramState = item.program;

    item.program = { status: "ended", result, endedAt: Date.now() };
    waiting.resolve(result);
    item.recordingInterrupted.abort();
    this.events.changed(listedSession(item));
  }

  private async observe<T extends Exclude<SnapshotResult | ScreenWaitResult, TerminalEndedResult>>(
    target: Managed | TerminalEndedResult,
    options: ScreenOptions,
    read: (session: Session) => Promise<T | { reason: "ended" }>,
    signal?: AbortSignal,
    deadline?: number,
  ): Promise<T | TerminalEndedResult> {
    if ("reason" in target) {
      return this.projectEnded(target, options);
    }

    const item = target;

    try {
      if (item.cleanup) {
        const ended: TerminalEndedResult = await this.waitForEnd(
          item,
          item.cleanup.confirmationFailed,
          signal,
          deadline,
        );

        return this.projectEnded(ended, options);
      }

      const observed = await this.readObservation(
        item,
        () =>
          read(
            this.recording({ workspaceId: item.session.workspaceId, sessionId: item.session.id }),
          ),
        signal,
        deadline,
      );

      if (observed.reason === "report" || observed.reason === "notice") {
        return observed;
      }

      if (item.program.status === "ended") {
        return this.projectEnded(item.program.result, options);
      }

      if (observed.reason === "ended") {
        throw new AppError("recording_unavailable", "Terminal end result is unavailable");
      }

      return observed;
    } catch (error) {
      if (item.cleanup) {
        await this.waitForEnd(item, item.cleanup.confirmationFailed, signal, deadline).catch(
          () => {},
        );
      }

      if (item.program.status === "ended") {
        return this.projectEnded(item.program.result, options);
      }

      throw error;
    }
  }

  private async waitForEnd(
    item: Managed,
    confirmationFailed: AbortSignal,
    signal?: AbortSignal,
    deadline?: number,
  ): Promise<TerminalEndedResult> {
    if (item.program.status === "ended") {
      return item.program.result;
    }

    const expired = new AbortController();
    let timer: NodeJS.Timeout | undefined;

    const timeout = (): void =>
      expired.abort(new AppError("recording_unavailable", "Terminal end result is still pending"));

    if (deadline !== undefined) {
      if (Date.now() >= deadline) {
        timeout();
      } else {
        timer = setTimeout(timeout, deadline - Date.now());
      }
    }

    const interrupted = AbortSignal.any([
      confirmationFailed,
      expired.signal,
      ...(signal ? [signal] : []),
    ]);

    try {
      return await waitFor(item.program.settled, interrupted);
    } finally {
      clearTimeout(timer);
    }
  }

  private async readObservation<T>(
    item: Managed,
    read: () => Promise<T>,
    signal?: AbortSignal,
    deadline?: number,
  ): Promise<T> {
    signal?.throwIfAborted();
    const reading = read();

    if (deadline === undefined) {
      return signal ? waitFor(reading, signal) : reading;
    }

    const finished = new AbortController();
    let timer: NodeJS.Timeout | undefined;

    const recordingIsHealthy = (): boolean =>
      !this.closing &&
      !item.cleanup &&
      !item.ending &&
      item.session.webStatus === "available" &&
      item.program.status === "awaiting-end";

    const unavailable = async (): Promise<never> => {
      for (;;) {
        if (recordingIsHealthy()) {
          if (item.recordingInterrupted.signal.aborted) {
            item.recordingInterrupted = new AbortController();
          }

          const interrupted = AbortSignal.any([item.recordingInterrupted.signal, finished.signal]);

          await new Promise<void>((resolve) => {
            if (interrupted.aborted) {
              resolve();
            } else {
              interrupted.addEventListener("abort", () => resolve(), { once: true });
            }
          });
        }

        finished.signal.throwIfAborted();
        const remaining = deadline - Date.now();

        if (remaining > 0) {
          const elapsed = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, remaining);
          });

          await waitFor(elapsed, finished.signal);
        }

        finished.signal.throwIfAborted();
        if (recordingIsHealthy()) {
          continue;
        }

        throw new AppError("recording_unavailable", "Terminal end result is still pending");
      }
    };

    try {
      const observed = Promise.race([reading, unavailable()]);

      return await (signal ? waitFor(observed, signal) : observed);
    } finally {
      finished.abort();
      clearTimeout(timer);
    }
  }

  async readAttachmentExit(
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<TerminalEndedResult | null> {
    // A successful tmux detach does not require a healthy recorder.
    const target = this.observationTarget(params, "program");

    if ("reason" in target) {
      return this.projectEnded(target, {});
    }

    if (!target.cleanup) {
      return null;
    }

    const ended = await this.waitForEnd(target, target.cleanup.confirmationFailed, signal);

    return this.projectEnded(ended, {});
  }

  activity(params: Record<string, unknown>): Promise<RpcResult<"sessions.activity">> {
    const target = this.observationTarget(params);

    if ("reason" in target) {
      const { lastInputAt, lastOutputAt } = target;

      return Promise.resolve({ lastInputAt, lastOutputAt });
    }

    return this.recorder.request({ type: "activity", sessionId: target.session.id });
  }

  snapshot(
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<RpcResult<"sessions.snapshot">> {
    const target = this.observationTarget(params);
    const options = parseScreenOptions(params);

    return this.observe<Exclude<SnapshotResult, TerminalEndedResult>>(
      target,
      options,
      ({ id: sessionId }) => this.recorder.request({ type: "snapshot", sessionId, options }),
      signal,
    );
  }

  send(params: Record<string, unknown>, signal?: AbortSignal): Promise<RpcResult<"sessions.send">> {
    const { id: sessionId } = this.recordingForRpc(params);
    const timeoutMs = parseTerminalTimeoutMs(params.timeoutMs ?? defaultTerminalOperationTimeoutMs);
    const input = parseSessionInput(params.input);
    const ifInput = params.ifInput === undefined ? undefined : parseInputPosition(params.ifInput);
    const deadline = Date.now() + timeoutMs;

    return this.recorder.requestInput(
      { type: "session.send", sessionId, input, ifInput, deadline },
      signal,
    );
  }

  wait(params: Record<string, unknown>, signal?: AbortSignal): Promise<RpcResult<"sessions.wait">> {
    const target = this.observationTarget(params);
    const timeoutMs = parseTerminalTimeoutMs(params.timeoutMs ?? defaultTerminalWaitTimeoutMs);
    const options = parseScreenWait(params);
    const deadline = Date.now() + timeoutMs;

    return this.observe<Exclude<ScreenWaitResult, TerminalEndedResult>>(
      target,
      options,
      ({ id: sessionId }) =>
        this.recorder.requestWait({ type: "wait", sessionId, options, deadline }, signal),
      signal,
      deadline,
    );
  }

  resize(
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<RpcResult<"sessions.resize">> {
    const { id: sessionId } = this.recordingForRpc(params);
    const timeoutMs = parseTerminalTimeoutMs(params.timeoutMs ?? defaultTerminalOperationTimeoutMs);
    const cols = parseTerminalCols(params.cols);
    const rows = parseTerminalRows(params.rows);
    const deadline = Date.now() + timeoutMs;

    return this.recorder.requestInput(
      { type: "session.resize", sessionId, cols, rows, deadline },
      signal,
    );
  }

  channelOpenStatus(target: SessionTarget) {
    const item: Managed = this.get(target);

    if (item.session.state !== "running") {
      throw new AppError("busy", "Terminal is still being created");
    }

    return { webStatus: item.session.webStatus };
  }

  channelStartTarget(
    id: string,
    here?: HereWorkspace,
  ): { socket: string; webStatus: Session["webStatus"] } {
    const item: Managed = this.get({ sessionId: id });

    if (here) {
      const workspace = this.metadata.workspace(item.session.workspaceId);

      if (item.workspaceIdentity !== here.workspaceIdentity) {
        throw new AppError(
          "source_changed",
          `Terminal workspace moved or replaced: ${workspace.path}`,
        );
      }

      checkHereDirectory({ path: workspace.path, identity: here.workspaceIdentity });
    }

    return {
      socket: item.socket,
      webStatus: item.session.webStatus,
    };
  }

  private track<T>(promise: Promise<T>) {
    this.jobs.add(promise);
    void promise.finally(() => this.jobs.delete(promise)).catch(() => {});

    return promise;
  }

  async create(options: CreateSession, signal: AbortSignal): Promise<Session> {
    if (this.closing) {
      throw new AppError("cancelled", "Agent is stopping");
    }

    // Pin before the first asynchronous check. An unlinked directory's number
    // can be reused as soon as its last handle closes.
    const flags: number =
      process.platform === "win32"
        ? constants.O_RDONLY
        : constants.O_RDONLY | constants.O_DIRECTORY;

    const root = this.metadata.workspace(options.workspaceId);
    const path = options.here?.directory.path ?? root.path;

    if (options.here) {
      checkHereLocation(root.path, options.here);
    }

    const workspace: number = openSync(path, flags);
    let registered: RegisteredCreation;

    try {
      const directory = { path, identity: workspaceIdentity(workspace) };

      if (options.here && directory.identity !== options.here.directory.identity) {
        throw new AppError("source_changed", "Current directory changed before launch");
      }

      let program: HereProgram | undefined;

      if (options.program) {
        const executable = await resolveHereExecutable(options.program.executable, path);

        program = { executable, args: options.program.args };
      } else {
        await access(this.config.shell, constants.X_OK);
      }

      registered = await this.registerCreation({ ...options, program }, directory, signal);
    } catch (error) {
      closeSync(workspace);
      throw error;
    }

    const { item, terminal } = registered;

    const operation = this.track(this.startCreation(item, terminal, workspace));

    item.creation = operation;

    void operation
      .finally(() => {
        item.creation = undefined;
      })
      .catch((error: unknown): void => {
        if (signal.aborted) {
          console.error(error);
        }
      });

    try {
      return await waitFor(operation, signal);
    } catch (error) {
      if (signal.aborted) {
        throw new OperationError(
          "cancelled",
          "Terminal creation confirmation was interrupted",
          "unknown",
          { sessionId: item.session.id },
        );
      }

      throw error;
    }
  }

  private registerCreation(
    { workspaceId, name, shortcutId, command, here, program }: CreateSession,
    directory: HereDirectory,
    signal: AbortSignal,
  ): Promise<RegisteredCreation> {
    return this.metadata.withSessionRegistration((metadata) => {
      signal.throwIfAborted();
      if (this.closing) {
        throw new AppError("cancelled", "Agent is stopping");
      }

      if (this.records.size >= this.config.limits.terminalSessionsPerDevice) {
        throw new AppError("busy", "Device terminal session limit reached");
      }

      if (shortcutId !== undefined && command !== undefined) {
        throw new AppError("invalid_argument", "command and shortcutId are mutually exclusive");
      }

      const workspace = this.metadata.workspace(workspaceId);

      const shortcut = shortcutId
        ? metadata.shortcuts.find((item) => item.id === shortcutId)
        : undefined;

      if (shortcutId && !shortcut) {
        throw new AppError("not_found", "Shortcut does not exist");
      }

      let sessionName = name ?? shortcut?.name;

      if (sessionName === undefined) {
        const occupied = new Set(
          [...this.records.values()]
            .filter((item) => item.session.workspaceId === workspaceId)
            .map((item) => item.session.name),
        );

        sessionName = "Shell";
        for (let number = 2; occupied.has(sessionName); number++) {
          sessionName = `Shell ${number}`;
        }
      }

      for (let attempt = 0; attempt < 8; attempt++) {
        const id = randomBytes(sessionIdBytes).toString("hex");

        if (this.records.has(id) || this.ended.has(id)) {
          continue;
        }

        const { socket } = sessionFiles(join(this.config.runDir, id));

        try {
          // Directory ownership and registration share the synchronous workspace boundary.
          mkdirSync(dirname(socket), { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            continue;
          }

          throw error;
        }

        let resolveEnd!: (result: TerminalEndedResult) => void;
        const settled = new Promise<TerminalEndedResult>((resolve) => (resolveEnd = resolve));

        const item: Managed = {
          workspaceIdentity: here?.workspaceIdentity ?? directory.identity,
          program: { status: "awaiting-end", settled, resolve: resolveEnd },
          paneStartup: { kind: "not-started" },
          recordingInterrupted: new AbortController(),
          session: {
            id,
            workspaceId,
            name: sessionName,
            createdAt: new Date().toISOString(),
            historyLines: metadata.settings.historyLines,
            state: "starting",
            webStatus: "unavailable",
          },
          socket,
        };

        this.records.set(id, item);

        return {
          item,
          terminal: {
            sessionId: id,
            workspaceId,
            socket,
            workspacePath: directory.path,
            workspaceRoot: here
              ? { path: workspace.path, identity: here.workspaceIdentity }
              : undefined,
            program,
            shell: this.config.shell,
            command: command ?? shortcut?.command,
            cols: agentLimits.terminalInitialCols,
            rows: agentLimits.terminalInitialRows,
            historyLines: item.session.historyLines,
          } satisfies CreateTerminal,
        };
      }

      throw new AppError("busy", "Could not allocate an unused terminal session ID");
    });
  }

  private async startCreation(
    item: Managed,
    options: CreateTerminal,
    workspace: number,
  ): Promise<Session> {
    item.workspace = workspace;

    try {
      this.events.changed(item.session);
      if (process.platform === "win32") {
        item.server = await startTerminalServer(options, limits.interactionTimeout, workspace);
      } else {
        await writePendingTerminalConfig(options, workspace);
      }

      if (this.closing) {
        throw new AppError("cancelled", "Agent is stopping");
      }

      const observer: ReplyObserver = {
        onSubmitted: (): void => {
          advancePaneStartup(item, { kind: "pending" });
        },
        onReply: (reply: Reply): void => {
          this.applyCreationReply(item, reply, "on-time");

          // A recording fault can precede the successful creation reply.
          if (
            reply.outcome === "succeeded" &&
            item.program.status === "awaiting-end" &&
            item.session.webReason === undefined
          ) {
            item.session.webStatus = "available";
          }
        },
        onRecorderExit: (): void => this.checkConfigAfterRecorderExit(item),
        afterTimeout:
          item.program.status === "awaiting-end"
            ? {
                until: item.program.settled,
                onReply: (reply: Reply): void =>
                  this.applyCreationReply(item, reply, "after-timeout"),
              }
            : undefined,
      };

      if (process.platform === "win32") {
        item.createRequest = this.recorder.create(options, observer);
        await item.createRequest.result;
      } else {
        await this.recorder.request<TerminalIdentity>({ type: "create", ...options }, observer);
      }

      if (item.program.status === "ended") {
        return { ...item.session, state: "running" };
      }

      this.markRunning(item);
      this.events.changed(item.session);

      return { ...item.session };
    } catch (error) {
      return await this.settleCreationFailure(item, error);
    }
  }

  private launchConfirmed(item: Managed): boolean {
    return (
      item.session.state === "running" ||
      existsSync(sessionFiles(dirname(item.socket)).launchAllowed)
    );
  }

  private markRunning(item: Managed): void {
    this.releaseWorkspace(item);
    item.session.state = "running";
  }

  private releaseWorkspace(item: Managed): void {
    if (item.workspace !== undefined) {
      closeSync(item.workspace);
      item.workspace = undefined;
    }
  }

  private applyCreationReply(
    item: Managed,
    reply: Reply,
    timing: "on-time" | "after-timeout",
  ): void {
    const error: KitelineError | undefined =
      reply.outcome === "succeeded" ? undefined : reply.error;

    const lateReason: string | undefined = timing === "after-timeout" ? error?.message : undefined;

    if (error?.code === recorderStartupCheckFailed) {
      const rejected: boolean = advancePaneStartup(item, { kind: "rejected", lateReason });

      if (rejected && !item.creation) {
        void this.track(this.cleanupOrThrow(item, { reason: "startup-failed" })).catch(
          console.error,
        );
      }
    } else if (reply.outcome === "failed") {
      advancePaneStartup(item, { kind: "not-started", lateReason });
    } else {
      advancePaneStartup(item, { kind: "possibly-started" });
    }
  }

  private checkConfigAfterRecorderExit(item: Managed): void {
    if (item.paneStartup.kind !== "pending") {
      return;
    }

    if (process.platform !== "win32") {
      const { pendingConfig, config } = sessionFiles(dirname(item.socket));

      try {
        const inspect = (path: string): Stats | undefined =>
          lstatSync(path, { throwIfNoEntry: false });

        if (inspect(pendingConfig)?.isFile() && !inspect(config) && !inspect(item.socket)) {
          advancePaneStartup(item, { kind: "unclaimed-config" });

          return;
        }
      } catch (error) {
        console.error("Could not check the pending terminal configuration:", error);
      }
    }

    advancePaneStartup(item, { kind: "possibly-started" });
  }

  private async settleCreationFailure(item: Managed, error: unknown): Promise<Session> {
    const { id } = item.session;

    if (item.createRequest && item.paneStartup.kind !== "not-started") {
      await item.createRequest.cancel();
    }

    const failure: KitelineError = asError(error);
    const evidence: RemovalEvidence = {};

    if (existsSync(sessionFiles(dirname(item.socket)).launchRejected)) {
      advancePaneStartup(item, { kind: "rejected" });
      await this.cleanupOrThrow(item, { reason: "startup-failed" });
      throw new OperationError(
        "conflict",
        "Terminal workspace directory changed before launch",
        "failed",
      );
    }

    if (item.paneStartup.kind !== "rejected" && !item.cleanup) {
      evidence.pane = await this.refreshPaneFacts(item).catch((cause: unknown): undefined => {
        failure.message += `; terminal inspection failed: ${asError(cause).message}`;

        return undefined;
      });
    }

    // A late reply can settle startup even when inspection failed.
    const startup: PaneStartup = item.paneStartup;

    if (startup.kind === "rejected") {
      evidence.reason = "startup-failed";
    } else if (
      startup.kind !== "not-started" &&
      !item.cleanup &&
      item.program.status === "awaiting-end"
    ) {
      if (evidence.pane?.kind === "pane" && evidence.pane.alive) {
        if (!this.launchConfirmed(item)) {
          throw OperationError.from(failure, "unknown", { sessionId: id });
        }

        this.markRunning(item);
        if (item.session.webReason === undefined) {
          this.recordingFailed(item, failure.message);
        } else {
          // The fault was already published while the session was still starting.
          this.events.changed(item.session);
        }

        return { ...item.session };
      }

      if (!evidence.pane || startup.kind === "pending") {
        throw OperationError.from(failure, "unknown", { sessionId: id });
      }
    }

    const cleanup: EndOutcome = await this.startOrJoinCleanup(item, evidence);

    throw creationErrorAfterCleanup(item, failure, cleanup);
  }

  rename(target: SessionTarget, name: string) {
    const item: Managed = this.get(target);

    item.session.name = name;
    this.events.changed(item.session);

    return item.session;
  }

  async end(target: { sessionId: string; workspaceId?: string }): Promise<{ ended: true }> {
    const item: Managed = this.get(target, "include-ended");

    item.ending = true;
    item.recordingInterrupted.abort();
    try {
      await item.creation?.catch(() => {});
      await item.recovery;
      const outcome: EndOutcome = await this.startOrJoinCleanup(item, { reason: "end" });

      if (outcome.kind === "retained") {
        throw OperationError.from(outcome.error, "partial", { ended: true });
      }

      if ("error" in outcome) {
        throw outcome.error;
      }

      return { ended: true };
    } finally {
      item.ending = false;
      // A concurrent reconnect may have completed while end held the input barrier.
      if (item.program.status === "awaiting-end" && item.session.webStatus === "available") {
        this.events.changed(item.session);
      }
    }
  }

  recover(target: SessionTarget): Session {
    const item: Managed = this.get(target);

    if (this.closing || item.ending) {
      throw new AppError("cancelled", "Terminal is ending");
    }

    if (item.creation || item.session.state !== "running") {
      throw new AppError("busy", "Terminal is still being created");
    }

    if (item.session.webStatus === "available" || item.recovery) {
      return { ...item.session };
    }

    this.beginRecovery(item);

    return { ...item.session };
  }

  private beginRecovery(item: Managed, observed?: TerminalFacts): void {
    item.recovery = this.track(
      this.reconnectRecorder(item, observed)
        .catch((error: unknown): void => {
          this.recordingFailed(item, asError(error).message);
        })
        .finally((): void => {
          item.recovery = undefined;
        }),
    );
  }

  private async reconnectRecorder(item: Managed, observed?: TerminalFacts): Promise<void> {
    const facts: TerminalFacts = observed ?? (await this.refreshPaneFacts(item));

    if (facts.kind === "missing" || !facts.alive) {
      await this.cleanupOrThrow(item, { pane: facts });

      return;
    }

    await this.openRecording(item, facts);
  }

  private async openRecording(
    item: Managed,
    facts: Extract<TerminalFacts, { kind: "pane" }>,
  ): Promise<void> {
    await this.recorder.request(
      {
        type: "recover",
        sessionId: item.session.id,
        ...facts.identity,
        cols: facts.cols,
        rows: facts.rows,
        historyLines: item.session.historyLines,
      },
      {
        onReply: (reply: Reply): void => {
          if (facts.alive && reply.outcome === "succeeded") {
            this.finishRecovery(item);
          }
        },
      },
    );
  }

  private finishRecovery(item: Managed): void {
    if (item.program.status === "ended") {
      return;
    }

    // The previous recorder can finish exiting while its replacement starts.
    delete item.session.webReason;
    item.session.webStatus = "available";
    if (!item.ending) {
      this.events.changed(item.session);
    }
  }

  async redraw(target: SessionTarget, signal?: AbortSignal): Promise<RpcResult<"sessions.redraw">> {
    const session = this.recording(target);

    await this.recorder.requestInput({ type: "redraw", sessionId: session.id }, signal);

    return { ...session };
  }

  private recordingFailed(item: Managed, reason: string): void {
    if (item.program.status === "ended") {
      return;
    }

    this.markUnavailable(item, reason);
  }

  private markUnavailable(item: Managed, reason: string): void {
    if (item.session.webStatus === "unavailable" && item.session.webReason === reason) {
      return;
    }

    item.session.webStatus = "unavailable";
    item.session.webReason = reason;
    item.recordingInterrupted.abort();
    this.events.changed(listedSession(item));
  }

  private message(message: RecorderMessage): void {
    if (message.type === "program.status" || message.type === "notice") {
      const item = this.records.get(message.sessionId);

      if (!item || item.program.status === "ended") {
        return;
      }

      advancePaneStartup(item, { kind: "possibly-started" });
      if (message.type === "notice") {
        const event: Extract<AgentEvent, { type: "terminal.notice" }> = {
          type: "terminal.notice",
          workspaceId: item.session.workspaceId,
          sessionId: item.session.id,
          name: item.session.name,
          noticeId: message.noticeId,
          reportedAt: message.reportedAt,
          notice: message.notice,
        };

        if (!message.notice.state) {
          item.lastNotice = noticeReport(event);
        }

        this.events.notice(event);
      } else if (
        JSON.stringify(item.session.programStatus) !== JSON.stringify(message.summary) ||
        JSON.stringify(item.session.status) !== JSON.stringify(message.status)
      ) {
        item.session.programStatus = message.summary;
        item.session.status = message.status;
        this.events.changed(item.session);
      }

      return;
    }

    if (message.type === "fault") {
      const item = this.records.get(message.sessionId);

      if (item) {
        this.recordingFailed(item, message.error.message);
      }
    } else if (message.type === "ended") {
      const item = this.records.get(message.sessionId);

      if (item) {
        void this.track(this.cleanupOrThrow(item, { recorderEnded: message.result })).catch(
          (error: unknown) => console.error(error),
        );
      }
    }

    this.events.frame(message);
  }

  private async refreshPaneFacts(item: Managed): Promise<TerminalFacts> {
    if (item.paneStartup.kind === "not-started") {
      return { kind: "missing" };
    }

    const { socket } = item;

    try {
      const output = await tmux(
        socket,
        [
          "list-panes",
          "-a",
          "-F",
          "#{pane_id} #{window_id} #{pane_dead} #{pane_width} #{pane_height} #{pane_dead_status}",
        ],
        { deadline: AbortSignal.timeout(this.config.limits.rpcTimeout) },
      );

      const result = /^(%\d+) (@\d+) (\S+) (\d+) (\d+)(?: ([^\r\n]*))?\s*$/.exec(output);
      const state = result && readPaneLife(socket, `${result[3]} ${result[6] ?? ""}`);

      if (!result || !state) {
        throw new Error("Cannot verify the managed terminal identity");
      }

      advancePaneStartup(item, { kind: "possibly-started" });

      return {
        kind: "pane",
        identity: { socket, paneId: result[1]!, windowId: result[2]! },
        alive: state.alive,
        cols: Number(result[4]),
        rows: Number(result[5]),
        exitCode: state.exitCode,
      };
    } catch (error) {
      if (item.server) {
        // An empty Windows server fails list-panes both before launch and after losing its pane.
        if (item.server.exited) {
          return { kind: "missing" };
        }

        throw error;
      }

      const unclaimed: boolean = item.paneStartup.kind === "unclaimed-config";

      if (tmuxServerMissing(error, { socketExpected: !unclaimed })) {
        if (unclaimed) {
          advancePaneStartup(item, { kind: "not-started" });
        }

        return { kind: "missing" };
      }

      throw error;
    }
  }

  private async checkUnavailable(): Promise<void> {
    if (this.closing || this.checking) {
      return;
    }

    this.checking = true;
    try {
      for (const item of this.records.values()) {
        if (
          item.session.webStatus !== "unavailable" ||
          item.creation ||
          item.cleanup ||
          item.recovery ||
          item.ending
        ) {
          continue;
        }

        const facts: TerminalFacts | undefined = await this.refreshPaneFacts(item).catch(
          (): undefined => undefined,
        );

        if (!facts || item.paneStartup.kind === "pending") {
          continue;
        }

        if (this.closing || item.cleanup || item.ending || item.recovery) {
          continue;
        }

        if (facts.kind === "missing" || !facts.alive || item.program.status === "ended") {
          await this.cleanupOrThrow(item, { pane: facts }).catch(console.error);
          continue;
        }

        if (item.paneStartup.kind === "rejected") {
          continue;
        }

        if (item.session.state === "starting") {
          if (!this.launchConfirmed(item)) {
            continue;
          }

          this.markRunning(item);
          this.events.changed(item.session);
        }

        this.beginRecovery(item, facts);
      }
    } finally {
      this.checking = false;
    }
  }

  private async cleanupOrThrow(item: Managed, evidence: RemovalEvidence): Promise<void> {
    const outcome: EndOutcome = await this.startOrJoinCleanup(item, evidence);

    if ("error" in outcome) {
      throw outcome.error;
    }
  }

  private startOrJoinCleanup(item: Managed, evidence: RemovalEvidence): Promise<EndOutcome> {
    if (evidence.recorderEnded) {
      advancePaneStartup(item, { kind: "possibly-started" });
      this.settleEnd(item, evidence.recorderEnded);
    }

    if (item.cleanup) {
      return item.cleanup.outcome;
    }

    const confirmationFailed: AbortController = new AbortController();

    item.recordingInterrupted.abort();

    const outcome: Promise<EndOutcome> = this.stopAndRelease(
      item,
      evidence,
      confirmationFailed,
    ).then((result: EndOutcome): EndOutcome => {
      // An end waiting on creation or recovery still needs the directory error after release.
      if (result.kind !== "released") {
        item.cleanup = undefined;
      }

      return result;
    });

    item.cleanup = { confirmationFailed: confirmationFailed.signal, outcome };

    return outcome;
  }

  private async stopAndRelease(
    item: Managed,
    { reason, pane }: RemovalEvidence,
    confirmationFailed: AbortController,
  ): Promise<EndOutcome> {
    let termination: TerminalTermination | undefined;

    const stopProgram = (): TerminalTermination =>
      (termination ??= this.stopTerminal(item, reason, pane));

    try {
      const mayHaveRecording: boolean =
        item.paneStartup.kind !== "not-started" && reason !== "startup-failed";

      if (item.program.status === "awaiting-end" && mayHaveRecording) {
        const terminateOnTimeout: (() => Promise<void>) | undefined =
          process.platform === "win32" && reason === "end"
            ? async (): Promise<void> => {
                await stopProgram().confirmed;
              }
            : undefined;

        try {
          await this.recorder.endSession(item.session.id, {
            terminateProgram: terminateOnTimeout,
          });
        } catch (error) {
          if (item.program.status === "awaiting-end") {
            throw error;
          }
        }
      }

      // endSession drains any prior result first. If no recorder saw this
      // natural exit, read the retained pane before destroying its server.
      if (
        pane?.kind === "pane" &&
        !pane.alive &&
        item.program.status === "awaiting-end" &&
        this.launchConfirmed(item)
      ) {
        try {
          await this.openRecording(item, pane);
        } catch (error) {
          this.settleEnd(item, {
            reason: "ended",
            explicit: false,
            exitCode: pane.exitCode,
            snapshotError: asError(error),
          });
        }
      }

      // The recorder can exit while endSession waits. An unclaimed config still needs a probe.
      if (item.paneStartup.kind === "unclaimed-config") {
        await this.refreshPaneFacts(item);
      }

      if (item.paneStartup.kind === "not-started") {
        confirmationFailed.abort(missingSession());
        if (item.server) {
          await item.server.job.stop();
          await item.server.drained;
        }
      } else {
        const stopping: TerminalTermination = stopProgram();
        const stopped: TerminationEvidence = await stopping.confirmed;

        if (item.program.status === "awaiting-end" && this.launchConfirmed(item)) {
          this.settleEnd(item, {
            reason: "ended",
            exitCode: stopped.exitCode,
            explicit: reason === "end" && stopped.explicit,
          });
        }

        await stopping.closed;
      }
    } catch (error) {
      if (item.program.status === "awaiting-end") {
        confirmationFailed.abort(error);

        return { kind: "unconfirmed", error };
      }

      const failure: KitelineError = asError(error);
      const message: string = `The terminal program ended but tmux cleanup failed: ${failure.message}`;

      this.markUnavailable(item, message);

      return { kind: "retained", error: new AppError(failure.code, message, failure.details) };
    }

    this.releaseWorkspace(item);
    this.records.delete(item.session.id);

    this.publishRemoval(item);
    const removal: Promise<void> = rm(dirname(item.socket), { recursive: true, force: true });

    this.directoryRemovals.add(removal);
    try {
      await removal;
    } catch (error) {
      return { kind: "released", error };
    } finally {
      this.directoryRemovals.delete(removal);
    }

    return { kind: "released" };
  }

  private publishRemoval(item: Managed): void {
    const { id: sessionId, workspaceId, name, status } = item.session;

    if (item.program.status !== "ended") {
      this.events.changed({ workspaceId, sessionId });

      return;
    }

    const { result, endedAt } = item.program;
    const { exitCode, explicit, lastInputAt, lastOutputAt } = result;

    const summary: EndedSession = {
      id: sessionId,
      workspaceId,
      name,
      endedAt,
      exitCode,
      explicit,
      lastInputAt,
      lastOutputAt,
      status,
      lastNotice: item.lastNotice,
    };

    this.ended.set(sessionId, { summary, result });
    if (this.ended.size > retainedEndedSessions) {
      const oldest = this.ended.values().next().value;

      if (oldest) {
        const removed = oldest.summary;

        this.ended.delete(removed.id);
        this.events.changed({ workspaceId: removed.workspaceId, sessionId: removed.id });
      }
    }

    this.events.changed({ workspaceId, sessionId, ended: summary });
  }

  private async probeServerWithClientExitGrace(item: Managed): Promise<TerminalFacts> {
    try {
      return await this.refreshPaneFacts(item);
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "command_failed") {
        throw error;
      }

      // During shutdown tmux refuses new clients while waiting for attached clients to exit.
      await delay(tmuxClientExitGraceMs);

      return this.refreshPaneFacts(item);
    }
  }

  private async recheckFailedTermination(
    item: Managed,
    terminationError: unknown,
    confirm: (result: TerminationEvidence) => void,
  ): Promise<void> {
    let facts: TerminalFacts;

    try {
      facts = await this.probeServerWithClientExitGrace(item);
    } catch (probeError) {
      // An interrupted kill-server may still execute after the client has exited.
      if (terminationError instanceof OperationError && terminationError.outcome === "unknown") {
        throw terminationError;
      }

      throw probeError;
    }

    if (facts.kind === "missing") {
      confirm({ exitCode: null, explicit: false });

      return;
    }

    // A dead pane proves the program exited, but the responding server still owns the socket.
    if (!facts.alive) {
      confirm({ exitCode: facts.exitCode, explicit: false });
    }

    throw terminationError;
  }

  private stopTerminal(
    item: Managed,
    reason: RemovalEvidence["reason"],
    observedPane?: TerminalFacts,
  ): TerminalTermination {
    let confirm!: (result: TerminationEvidence) => void;
    let fail!: (error: unknown) => void;

    const confirmed: Promise<TerminationEvidence> = new Promise(
      (resolve: typeof confirm, reject: typeof fail): void => {
        confirm = resolve;
        fail = reject;
      },
    );

    const server: Managed["server"] = item.server;

    if (!server && observedPane?.kind === "pane" && !observedPane.alive) {
      confirm({ exitCode: observedPane.exitCode, explicit: false });
    }

    const closed: Promise<void> = (async (): Promise<void> => {
      try {
        const result: TerminationEvidence = await killTerminalServer(
          item.socket,
          AbortSignal.timeout(this.config.limits.rpcTimeout),
        );

        confirm(result);
      } catch (error) {
        if (!server) {
          return this.recheckFailedTermination(item, error, confirm);
        }

        let facts: TerminalFacts | undefined = observedPane;

        if (reason === "end" && item.program.status === "awaiting-end") {
          try {
            facts = await this.refreshPaneFacts(item);
          } catch (inspectionError) {
            console.error(
              "Could not determine the terminal state before ending it:",
              inspectionError,
            );
          }
        }

        if (facts?.kind !== "pane" || facts.alive) {
          // Without a verified dead pane, stopping the Job is the termination proof.
          await server.job.stop();
        }

        if (facts?.kind === "pane") {
          confirm({ exitCode: facts.exitCode, explicit: facts.alive });
        } else {
          confirm({ exitCode: null, explicit: false });
        }
      } finally {
        if (server) {
          await server.job.stop();
          await server.drained;
        }
      }

      if (process.platform !== "win32") {
        const facts: TerminalFacts = await this.probeServerWithClientExitGrace(item);

        if (facts.kind !== "missing") {
          throw new AppError("command_failed", "tmux server is still running after kill-server");
        }
      }
    })();

    void closed.catch(fail);

    return { confirmed, closed };
  }

  async close(): Promise<void> {
    this.closing = true;

    // A session leaves the registry before its directory removal settles.
    const registrations: Managed[] = [...this.records.values()];
    const pendingRemovals: Promise<void>[] = [...this.directoryRemovals];

    for (const item of registrations) {
      item.recordingInterrupted.abort();
    }

    clearInterval(this.lifeTimer);
    if (process.platform === "win32") {
      await Promise.all(
        registrations.map((item: Managed): Promise<void> | undefined =>
          item.createRequest?.cancel(),
        ),
      );

      const starting: Promise<Session | void>[] = [];

      for (const item of registrations) {
        if (item.creation) {
          starting.push(item.creation);
        }

        if (item.recovery) {
          starting.push(item.recovery);
        }
      }

      await Promise.allSettled(starting);
      await Promise.all([this.recorder.close(), Promise.allSettled([...this.jobs])]);
    } else {
      await Promise.allSettled([...this.jobs]);
      await this.recorder.close();
    }

    const results: PromiseSettledResult<void>[] = await Promise.allSettled([
      ...pendingRemovals,
      ...registrations.map(
        (item: Managed): Promise<void> => this.cleanupOrThrow(item, { reason: "end" }),
      ),
    ]);

    const errors: unknown[] = [];

    for (const result of results) {
      if (result.status === "rejected") {
        errors.push(result.reason);
      }
    }

    if (errors.length) {
      throw new AggregateError(errors, "Some terminals could not be ended");
    }
  }
}
