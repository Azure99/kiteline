import { agentLimits } from "../limits.js";
import { recorderStartupCheckFailed } from "@kiteline/shared/protocol/ipc";
import { randomBytes } from "node:crypto";
import { access, rm } from "node:fs/promises";
import { constants, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  AppError,
  OperationError,
  asError,
  defaultTerminalOperationTimeoutMs,
  defaultTerminalWaitTimeoutMs,
  limits,
  parseInputPosition,
  parseScreenWait,
  parseSessionInput,
  parseScreenOptions,
  parseTerminalCols,
  parseTerminalRows,
  parseTerminalTimeoutMs,
  string,
  type Session,
  type AgentEvent,
  type RpcResult,
  type TerminalEndedResult,
  type ScreenOptions,
  type SnapshotResult,
  type ScreenWaitResult,
} from "@kiteline/shared/protocol";
import type {
  CreateTerminal,
  RecorderMessage,
  TerminalIdentity,
} from "@kiteline/shared/protocol/ipc";
import {
  killTerminalServer,
  readPaneLife,
  sessionFiles,
  tmux,
  tmuxServerMissing,
} from "@kiteline/shared/terminal/node";
import { startTerminalServer } from "@kiteline/shared/terminal/windows";
import type { AgentConfig } from "../config.js";
import type { MetadataStore } from "../metadata.js";
import { Recorder, type Creation } from "./recorder.js";
import { sessionIdBytes } from "./paths.js";

const retainedEndedSessions = 64;

interface Managed {
  session: Session;
  socket: string;
  creation?: Promise<Session>;
  // A recorder timeout can leave creation in flight; a missing tmux server is not yet proof of failure.
  creationMayArrive?: boolean;
  createRequest?: Creation;
  server?: Awaited<ReturnType<typeof startTerminalServer>>;
  cleanup?: Promise<void>;
  recovery?: Promise<void>;
  ending?: boolean;
  completion: SessionCompletion;
  endConfirmation?: { failed: AbortSignal };
  recordingInterrupted: AbortController;
}

interface SessionCompletion {
  result?: TerminalEndedResult;
  settled: Promise<TerminalEndedResult>;
  resolve: (result: TerminalEndedResult) => void;
}

interface TerminalTermination {
  confirmed: Promise<Pick<TerminalEndedResult, "exitCode" | "explicit">>;
  closed: Promise<void>;
}

interface SessionTarget {
  workspaceId: string;
  sessionId: string;
}

interface CreateSession {
  workspaceId: string;
  name?: string;
  shortcutId?: string;
  command?: string;
}

interface SessionEvents {
  changed(workspaceId: string): void;
  frame(message: RecorderMessage): void;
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
  reason?: "cleanup" | "end" | "startup-failed";
  recorderEnded?: TerminalEndedResult;
  pane?: TerminalFacts;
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
  private ended = new Map<string, { workspaceId: string; completion: SessionCompletion }>();
  private jobs = new Set<Promise<unknown>>();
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
            if (process.platform !== "win32") {
              item.creationMayArrive = false;
            }

            this.message({
              type: "fault",
              sessionId: item.session.id,
              error: { code: "recording_unavailable", message: reason },
            });
          }
        },
      },
    );

    this.lifeTimer = setInterval(() => {
      void this.track(this.checkUnavailable()).catch(console.error);
    }, 2000);

    this.lifeTimer.unref();
  }

  list(workspaceId?: string) {
    return {
      sessions: [...this.records.values()]
        .map((item) => item.session)
        .filter((session) => !workspaceId || session.workspaceId === workspaceId),
    };
  }

  private get({ sessionId, workspaceId }: { sessionId: string; workspaceId?: string }) {
    const item = this.records.get(sessionId);

    if (!item || (workspaceId && item.session.workspaceId !== workspaceId)) {
      throw new AppError("not_found", "Terminal session does not exist");
    }

    return item;
  }

  private recording(target: SessionTarget) {
    const item = this.get(target);

    if (item.session.webStatus !== "available" || item.ending) {
      throw new AppError("recording_unavailable", "Recover terminal recording first");
    }

    return item.session;
  }

  private recordingForRpc(params: Record<string, unknown>) {
    return this.recording({
      sessionId: string(params.sessionId),
      workspaceId: string(params.workspaceId),
    });
  }

  private observationTarget(params: Record<string, unknown>): Managed | TerminalEndedResult {
    const target = { workspaceId: string(params.workspaceId), sessionId: string(params.sessionId) };
    const retained = this.ended.get(target.sessionId);

    if (retained?.workspaceId === target.workspaceId && retained.completion.result) {
      return retained.completion.result;
    }

    const item = this.get(target);

    if (!item.completion.result && !item.endConfirmation) {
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

  private settleEnd(item: Managed, result: TerminalEndedResult): TerminalEndedResult {
    if (item.completion.result) {
      return item.completion.result;
    }

    item.completion.result = result;
    item.completion.resolve(result);
    item.recordingInterrupted.abort();

    return result;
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

    if (item.completion.result) {
      return this.projectEnded(item.completion.result, options);
    }

    try {
      if (item.endConfirmation) {
        const ended = await this.waitForEnd(item, item.endConfirmation.failed, signal, deadline);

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

      if (observed.reason === "matched") {
        return observed;
      }

      if (item.completion.result) {
        return this.projectEnded(item.completion.result, options);
      }

      if (observed.reason === "ended") {
        throw new AppError("recording_unavailable", "Terminal end result is unavailable");
      }

      return observed;
    } catch (error) {
      if (item.endConfirmation) {
        await this.waitForEnd(item, item.endConfirmation.failed, signal, deadline).catch(() => {});
      }

      if (item.completion.result) {
        return this.projectEnded(item.completion.result, options);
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
    if (item.completion.result) {
      return item.completion.result;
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
      return await waitFor(item.completion.settled, interrupted);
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
      !item.completion.result;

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

  snapshot(
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<RpcResult<"sessions.snapshot">> {
    const target = this.observationTarget(params);
    const options = parseScreenOptions(params);

    return this.observe<Exclude<SnapshotResult, TerminalEndedResult>>(
      target,
      options,
      ({ id: sessionId, historyGap }) =>
        this.recorder.request({ type: "snapshot", sessionId, options, historyGap }),
      signal,
    );
  }

  send(params: Record<string, unknown>): Promise<RpcResult<"sessions.send">> {
    const { id: sessionId } = this.recordingForRpc(params);
    const timeoutMs = parseTerminalTimeoutMs(params.timeoutMs ?? defaultTerminalOperationTimeoutMs);
    const input = parseSessionInput(params.input);
    const ifInput = params.ifInput === undefined ? undefined : parseInputPosition(params.ifInput);
    const deadline = Date.now() + timeoutMs;

    return this.recorder.request({ type: "session.send", sessionId, input, ifInput, deadline });
  }

  wait(params: Record<string, unknown>, signal?: AbortSignal): Promise<RpcResult<"sessions.wait">> {
    const target = this.observationTarget(params);
    const timeoutMs = parseTerminalTimeoutMs(params.timeoutMs ?? defaultTerminalWaitTimeoutMs);
    const options = parseScreenWait(params);
    const deadline = Date.now() + timeoutMs;

    return this.observe<Exclude<ScreenWaitResult, TerminalEndedResult>>(
      target,
      options,
      ({ id: sessionId, historyGap }) =>
        this.recorder.request({ type: "wait", sessionId, options, historyGap, deadline }),
      signal,
      deadline,
    );
  }

  resize(params: Record<string, unknown>): Promise<RpcResult<"sessions.resize">> {
    const { id: sessionId } = this.recordingForRpc(params);
    const timeoutMs = parseTerminalTimeoutMs(params.timeoutMs ?? defaultTerminalOperationTimeoutMs);
    const cols = parseTerminalCols(params.cols);
    const rows = parseTerminalRows(params.rows);
    const deadline = Date.now() + timeoutMs;

    return this.recorder.request({ type: "session.resize", sessionId, cols, rows, deadline });
  }

  channelOpenStatus(target: SessionTarget) {
    const item = this.get(target);

    if (item.session.state !== "running") {
      throw new AppError("busy", "Terminal is still being created");
    }

    return { webStatus: item.session.webStatus };
  }

  channelStartTarget(id: string) {
    const item = this.get({ sessionId: id });

    return {
      socket: item.socket,
      webStatus: item.session.webStatus,
      historyGap: item.session.historyGap,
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

    await access(this.config.shell, constants.X_OK);
    const { item, terminal } = await this.registerCreation(options, signal);

    this.events.changed(item.session.workspaceId);
    const operation = this.track(this.startCreation(item, terminal));

    item.creation = operation;

    void operation
      .finally(() => {
        item.creation = undefined;
      })
      .catch(() => {});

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
    { workspaceId, name, shortcutId, command }: CreateSession,
    signal: AbortSignal,
  ): Promise<{ item: Managed; terminal: CreateTerminal }> {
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
          completion: { settled, resolve: resolveEnd },
          recordingInterrupted: new AbortController(),
          session: {
            id,
            workspaceId,
            name: sessionName,
            createdAt: new Date().toISOString(),
            historyLines: metadata.settings.historyLines,
            state: "starting",
            webStatus: "unavailable",
            historyGap: false,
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
            workspacePath: workspace.path,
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

  private async startCreation(item: Managed, options: CreateTerminal): Promise<Session> {
    const { id, workspaceId } = item.session;

    try {
      if (process.platform === "win32") {
        item.server = await startTerminalServer(options, limits.interactionTimeout);
      }

      if (this.closing) {
        throw new AppError("cancelled", "Agent is stopping");
      }

      item.creationMayArrive = true;
      if (process.platform === "win32") {
        item.createRequest = this.recorder.create(options);
        await item.createRequest.result;
      } else {
        await this.recorder.request<TerminalIdentity>({
          type: "create",
          ...options,
        });
      }

      item.creationMayArrive = false;
      if (item.completion.result) {
        return { ...item.session, state: "running" };
      }

      if (!this.records.has(id) || item.cleanup) {
        throw new OperationError(
          "io_error",
          "Terminal creation could not be confirmed",
          "unknown",
          {
            sessionId: id,
          },
        );
      }

      item.session.state = "running";
      item.session.webStatus = "available";
      this.events.changed(workspaceId);

      return { ...item.session };
    } catch (error) {
      return this.settleCreationFailure(item, error);
    }
  }

  private async settleCreationFailure(item: Managed, error: unknown): Promise<Session> {
    const { id } = item.session;

    if (process.platform === "win32") {
      await item.createRequest?.cancel();
      item.creationMayArrive = false;
    } else if (!(error instanceof OperationError)) {
      item.creationMayArrive = false;
    }

    if (error instanceof AppError && error.code === recorderStartupCheckFailed) {
      item.creationMayArrive = false;
      try {
        await this.remove(item, { reason: "startup-failed" });
      } catch (cleanupError) {
        throw new OperationError(
          "unsupported",
          `${error.message}; terminal cleanup failed: ${asError(cleanupError).message}`,
          "unknown",
          { sessionId: id },
        );
      }

      if (error instanceof OperationError) {
        throw new OperationError(
          "unsupported",
          error.message,
          error.outcome,
          error.result,
          error.details,
        );
      }

      throw new AppError("unsupported", error.message, error.details);
    }

    if (!this.records.has(id)) {
      throw new OperationError(
        "io_error",
        "Terminal was created and then ended; check the session list",
        "unknown",
        {
          sessionId: id,
        },
      );
    }

    const facts = await this.refreshPaneFacts(item).catch(() => undefined);

    if (facts?.kind === "pane" && facts.alive) {
      item.session.state = "running";
      this.unavailable(item, asError(error).message);

      return { ...item.session };
    }

    if (facts && !item.creationMayArrive) {
      await this.remove(item, { pane: facts });
      throw error;
    }

    throw new OperationError(
      "io_error",
      "Could not confirm terminal creation; check the session list",
      "unknown",
      {
        sessionId: id,
      },
    );
  }

  rename(target: SessionTarget, name: string) {
    const item = this.get(target);

    item.session.name = name;
    this.events.changed(item.session.workspaceId);

    return item.session;
  }

  async end(target: { sessionId: string; workspaceId?: string }): Promise<{ ended: true }> {
    const item = this.get(target);

    item.ending = true;
    item.recordingInterrupted.abort();
    try {
      await item.creation?.catch(() => {});
      await item.recovery;
      await this.remove(item, { reason: "end" });

      return { ended: true };
    } finally {
      item.ending = false;
    }
  }

  recover(target: SessionTarget): Session {
    const item = this.get(target);
    const { id, workspaceId } = item.session;

    if (this.closing || item.ending) {
      throw new AppError("cancelled", "Terminal is ending");
    }

    if (item.creation || item.session.state !== "running") {
      throw new AppError("busy", "Terminal is still being created");
    }

    if (item.session.webStatus === "available" || item.recovery) {
      return { ...item.session };
    }

    item.session.webStatus = "recovering";
    delete item.session.webReason;
    item.recordingInterrupted.abort();
    this.events.changed(workspaceId);

    item.recovery = this.track(
      (async () => {
        try {
          const facts = await this.refreshPaneFacts(item);

          if (facts.kind === "missing" || !facts.alive) {
            await this.remove(item, { pane: facts });

            return;
          }

          await this.recorder.request({
            type: "recover",
            sessionId: id,
            ...facts.identity,
            cols: facts.cols,
            rows: facts.rows,
            historyLines: item.session.historyLines,
          });

          if (this.records.get(id) === item && !item.cleanup && !item.ending) {
            item.session.webStatus = "available";
            delete item.session.webReason;
            this.events.changed(workspaceId);
          }
        } catch (error) {
          if (this.records.get(id) === item && !item.cleanup) {
            this.unavailable(item, asError(error).message);
          }
        } finally {
          item.recovery = undefined;
        }
      })(),
    );

    return { ...item.session };
  }

  async redraw(target: SessionTarget) {
    const session = this.recording(target);

    await this.recorder.request({ type: "redraw", sessionId: session.id });

    return { ...session };
  }

  private unavailable(item: Managed, reason: string): void {
    item.session.webStatus = "unavailable";
    item.session.historyGap = true;
    item.session.webReason = reason;
    item.recordingInterrupted.abort();
    this.events.changed(item.session.workspaceId);
  }

  private message(message: RecorderMessage): void {
    if (message.type === "program.status") {
      const item = this.records.get(message.sessionId);

      if (item && JSON.stringify(item.session.programStatus) !== JSON.stringify(message.summary)) {
        item.session.programStatus = message.summary;
        this.events.changed(item.session.workspaceId);
      }

      return;
    }

    if (message.type === "notice") {
      const item = this.records.get(message.sessionId);

      if (item) {
        this.events.notice({
          type: "terminal.notice",
          workspaceId: item.session.workspaceId,
          sessionId: item.session.id,
          name: item.session.name,
          notice: message.notice,
        });
      }

      return;
    }

    if (message.type === "fault") {
      const item = this.records.get(message.sessionId);

      if (item) {
        this.unavailable(item, message.error.message);
      }
    } else if (message.type === "ended") {
      const item = this.records.get(message.sessionId);

      if (item) {
        void this.track(this.remove(item, { recorderEnded: message.result })).catch(
          (error: unknown) => console.error(error),
        );
      }
    }

    this.events.frame(message);
  }

  private async refreshPaneFacts(item: Managed): Promise<TerminalFacts> {
    const facts = await this.inspect(item.socket);

    if (facts.kind === "pane") {
      item.creationMayArrive = false;
    }

    return facts;
  }

  private async inspect(socket: string): Promise<TerminalFacts> {
    try {
      const output = await tmux(
        socket,
        [
          "list-panes",
          "-a",
          "-F",
          "#{pane_id} #{window_id} #{pane_dead} #{pane_width} #{pane_height} #{pane_dead_status}",
        ],
        undefined,
        AbortSignal.timeout(this.config.limits.rpcTimeout),
      );

      if (process.platform === "win32" && !output.trim()) {
        return { kind: "missing" };
      }

      const result = /^(%\d+) (@\d+) (\S+) (\d+) (\d+)(?: ([^\r\n]*))?\s*$/.exec(output);
      const state = result && readPaneLife(socket, `${result[3]} ${result[6] ?? ""}`);

      if (!result || !state) {
        throw new Error("Cannot verify the managed terminal identity");
      }

      return {
        kind: "pane",
        identity: { socket, paneId: result[1]!, windowId: result[2]! },
        alive: state.alive,
        cols: Number(result[4]),
        rows: Number(result[5]),
        exitCode: state.exitCode,
      };
    } catch (error) {
      if (tmuxServerMissing(error)) {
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

        const facts = await this.refreshPaneFacts(item).catch(() => undefined);

        if (facts?.kind === "pane" && facts.alive && item.session.state === "starting") {
          item.session.state = "running";
          this.events.changed(item.session.workspaceId);
        } else if (facts && (facts.kind === "missing" || !facts.alive) && !item.creationMayArrive) {
          await this.remove(item, { pane: facts });
        }
      }
    } finally {
      this.checking = false;
    }
  }

  private remove(item: Managed, evidence: RemovalEvidence = {}): Promise<void> {
    if (evidence.recorderEnded) {
      this.settleEnd(item, evidence.recorderEnded);
    }

    if (item.cleanup) {
      return item.cleanup;
    }

    if (this.records.get(item.session.id) !== item) {
      return Promise.resolve();
    }

    const reason = evidence.reason ?? "cleanup";
    const confirmationFailed = new AbortController();

    item.endConfirmation = { failed: confirmationFailed.signal };
    item.recordingInterrupted.abort();

    item.cleanup = (async () => {
      let termination: TerminalTermination | undefined;

      const stopProgram = (): TerminalTermination =>
        (termination ??= this.stopTerminal(item, reason, evidence.pane));

      try {
        if (!item.completion.result && reason !== "startup-failed") {
          const terminateOnTimeout =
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
            if (!item.completion.result) {
              throw error;
            }
          }
        }

        const stopped = await stopProgram().confirmed;

        this.settleEnd(item, {
          reason: "ended",
          exitCode: stopped.exitCode,
          explicit: reason === "end" && stopped.explicit,
        });
      } catch (error) {
        if (!item.completion.result) {
          confirmationFailed.abort(error);
        }

        throw error;
      } finally {
        item.endConfirmation = undefined;
      }

      await stopProgram().closed;
      this.records.delete(item.session.id);

      this.ended.set(item.session.id, {
        workspaceId: item.session.workspaceId,
        completion: item.completion,
      });

      if (this.ended.size > retainedEndedSessions) {
        const oldestSessionId = this.ended.keys().next().value;

        if (oldestSessionId !== undefined) {
          this.ended.delete(oldestSessionId);
        }
      }

      this.events.changed(item.session.workspaceId);
      await rm(dirname(item.socket), { recursive: true, force: true });
    })().finally(() => {
      item.cleanup = undefined;
    });

    return item.cleanup;
  }

  private stopTerminal(
    item: Managed,
    reason: "cleanup" | "end" | "startup-failed",
    observedPane?: TerminalFacts,
  ): TerminalTermination {
    type TerminationEvidence = Pick<TerminalEndedResult, "exitCode" | "explicit">;

    let confirm!: (result: TerminationEvidence) => void;
    let fail!: (error: unknown) => void;

    const confirmed = new Promise<TerminationEvidence>((resolve, reject) => {
      confirm = resolve;
      fail = reject;
    });

    const server = item.server;
    let jobStopping: Promise<void> | undefined;

    const stopJob = (): Promise<void> =>
      server ? (jobStopping ??= server.job.stop()) : Promise.resolve();

    const closed = (async (): Promise<void> => {
      let result: TerminationEvidence = { exitCode: null, explicit: false };

      try {
        try {
          result = await killTerminalServer(
            item.socket,
            AbortSignal.timeout(this.config.limits.rpcTimeout),
          );

          confirm(result);
        } catch (error) {
          if (!server) {
            const facts = await this.refreshPaneFacts(item);

            if (facts.kind === "pane" && facts.alive) {
              throw error;
            }

            const pane = facts.kind === "pane" ? facts : observedPane;

            result = {
              exitCode: pane?.kind === "pane" ? pane.exitCode : null,
              explicit: false,
            };

            confirm(result);
          } else {
            let facts = observedPane;

            if (reason === "end" && !item.completion.result) {
              try {
                facts = await this.refreshPaneFacts(item);
              } catch (inspectionError) {
                console.error(
                  "Could not determine the terminal state before ending it:",
                  inspectionError,
                );
              }
            }

            if (facts?.kind === "pane") {
              result = { exitCode: facts.exitCode, explicit: facts.alive };
            }

            if (facts?.kind === "pane" && !facts.alive) {
              confirm(result);
            } else {
              // Without a verified dead pane, stopping the Job is the termination proof.
              await stopJob();
              confirm(result);
            }
          }
        }
      } catch (error) {
        fail(error);
        throw error;
      } finally {
        if (server) {
          await stopJob();
          await server.drained;
        }
      }
    })();

    void closed.catch(() => {});

    return { confirmed, closed };
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const item of this.records.values()) {
      item.recordingInterrupted.abort();
    }

    clearInterval(this.lifeTimer);
    if (process.platform === "win32") {
      await Promise.all([...this.records.values()].map((item) => item.createRequest?.cancel()));

      const starting = [...this.records.values()].flatMap((item) =>
        [item.creation, item.recovery].filter((operation) => operation !== undefined),
      );

      await Promise.allSettled(starting);
      await Promise.all([this.recorder.close(), Promise.allSettled([...this.jobs])]);
    } else {
      await Promise.allSettled([...this.jobs]);
      await this.recorder.close();
    }

    const results = await Promise.allSettled(
      [...this.records.values()].map((item) => this.remove(item, { reason: "end" })),
    );

    const errors = results
      .filter((result) => result.status === "rejected")
      .map((result) => result.reason as unknown);

    if (errors.length) {
      throw new AggregateError(errors, "Some terminals could not be ended");
    }
  }
}
