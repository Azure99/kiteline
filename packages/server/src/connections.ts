import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { controlWritable, heartbeat } from "@kiteline/shared/protocol/ws";
import {
  AppError,
  appVersion,
  checkMetadata,
  controlCloseCodes,
  limits,
  parseWatchTarget,
  record,
  reportKey,
  noticeReport,
  retainsNotice,
  terminalReminderIds,
  terminalNoticeBodyBytes,
  terminalNoticeTitleBytes,
  isWriteRpc,
  string,
  type AgentControlMessage,
  type ServerControlMessage,
  type TaskSnapshot,
  type BrowserEvent,
  type BrowserWatchTarget,
  type WatchTarget,
  type Metadata,
  type Device,
  type DeviceTaskSummary,
  type Reply,
  type SessionRoster,
  type TerminalReport,
  type SessionInfo,
  type SessionChange,
  type EndedSession,
  type SessionRow,
} from "@kiteline/shared/protocol";
import { WriteReceipts, pendingReply } from "./write-receipts.js";
import type { Login, Store } from "./store.js";
import {
  permitsDevice,
  requireDevice,
  requireVersion,
  serverError,
  versionMismatch,
} from "./http.js";
import {
  checkReply,
  parseHello,
  parseRequestProgress,
  parseTerminalNotice,
  parseWorkspaceEvent,
  parseSessionChange,
  parseSessionList,
} from "./agent-messages.js";
import { projectTaskSnapshot } from "./task-summary.js";
import { Channels, type ChannelPolicy } from "./channels.js";
import { encodeControl, type EncodedControl } from "./control-message.js";

const helloDeadlineMs = 30_000;
const watchTargetLimit = 128;

interface ReportView {
  reportId: string;
  viewed: "seen" | "visited";
}

function visited(view: ReportView | undefined, report: TerminalReport): boolean {
  return view?.reportId === report.reportId && view.viewed === "visited";
}

interface SessionObservation {
  row: SessionRow;
  revision: number;
  programView?: ReportView;
  noticeView?: ReportView;
}

interface DeviceRoster {
  live: Map<string, SessionObservation>;
  ended: Map<string, EndedSession>;
}

export interface AgentConnection {
  id: string;
  connectionId: string;
  socket: WebSocket;
  snapshot?: Metadata;
  editorBytes?: number;
  environment?: Device["environment"];
  taskSnapshot?: TaskSnapshot;
  roster: DeviceRoster;
  sessionsReady: boolean;
}

type OnlineAgentConnection = AgentConnection &
  Required<Pick<AgentConnection, "snapshot" | "editorBytes" | "environment">>;

interface Pending {
  waiting: boolean;
  sessionList?: "workspace" | "device";
  completedItems?: number;
  loginId: string;
  connection: AgentConnection;
  resolve: (reply: Reply) => void;
}

interface Browser {
  socket: WebSocket;
  login: Login;
  targets: BrowserWatchTarget[];
  syncing?: boolean;
}

type Report = Extract<BrowserEvent, { type: "terminal.notice" }>;

export class Connections {
  readonly channels: Channels;
  readonly receipts = new WriteReceipts();
  private readonly reports = new Map<string, Report>();
  private reportTime = 0;
  private readonly agents = new Map<string, OnlineAgentConnection>();
  private readonly sessionEpoch = randomUUID();
  private readonly sessionRevisions = new Map<string, number>();
  private readonly rosters = new Map<string, DeviceRoster>();
  private readonly handshakes = new Set<AgentConnection>();
  private readonly releases = new Map<string, NonNullable<Device["release"]>>();
  private readonly browsers = new Set<Browser>();
  private readonly pending = new Map<string, Pending>();
  private readonly expiry: NodeJS.Timeout;

  constructor(
    private store: Store,
    channelPolicy?: Partial<ChannelPolicy>,
  ) {
    this.channels = new Channels(this, channelPolicy);

    this.expiry = setInterval(() => {
      try {
        this.receipts.expire();
        const expired = this.store.expiredLogins();

        // Expiry already invalidated these logins; deletion only clears persisted state.
        for (const { id } of expired) {
          this.closeLogin(id);
        }

        for (const { id } of expired) {
          this.store.logout(id);
        }
      } catch (error) {
        serverError(error);
      }
    }, 1000);

    this.expiry.unref();
  }

  send(socket: WebSocket, value: ServerControlMessage | BrowserEvent) {
    // Unbudgeted on purpose: a budget would drop these instead of sending them, including large
    // devices.changed lists.
    if (controlWritable(socket)) {
      socket.send(JSON.stringify(value));
    }
  }

  sendEncoded(socket: WebSocket, text: EncodedControl): boolean {
    if (!controlWritable(socket)) {
      return false;
    }

    socket.send(text);

    return true;
  }

  online(deviceId: string) {
    return this.agents.get(deviceId);
  }

  // HTTP receipts can overtake a disconnect and a new control connection on the event stream.
  private advanceSessionRevision(deviceId: string): number {
    const next = (this.sessionRevisions.get(deviceId) ?? 0) + 1;

    this.sessionRevisions.set(deviceId, next);

    return next;
  }

  private pendingNotice(
    deviceId: string,
    session: Pick<SessionRow, "id" | "workspaceId">,
  ): TerminalReport | undefined {
    const { workspaceId, id: sessionId } = session;
    const report = this.reports.get(reportKey({ deviceId, workspaceId, sessionId }));

    return report && !report.notice.state ? noticeReport(report) : undefined;
  }

  private sessionInfo(deviceId: string, session: SessionObservation): SessionInfo {
    const { row, programView, noticeView } = session;
    const { name, state, webStatus, programStatus, status } = row;
    const pendingNotice = this.pendingNotice(deviceId, row);

    const views = terminalReminderIds({ status, pendingNotice }).map((reportId) => {
      const view = reportId === status?.reportId ? programView : noticeView;

      return view?.reportId === reportId ? view.viewed : undefined;
    });

    let viewed: SessionInfo["viewed"];

    if (views.length && views.every(Boolean)) {
      viewed = views.includes("seen") ? "seen" : "visited";
    }

    const programVisited = status && visited(programView, status);
    let reminder: SessionInfo["reminder"];

    if (status?.state === "blocked" || status?.state === "error") {
      reminder = status.state;
    } else if (status?.state === "done" && !programVisited) {
      reminder = "done";
    } else if (pendingNotice && !visited(noticeView, pendingNotice)) {
      reminder = "notice";
    }

    return {
      name,
      state,
      webStatus,
      programStatus,
      status,
      pendingNotice,
      reminder,
      viewed,
      programVisited: programVisited || undefined,
    };
  }

  private endedInfo(deviceId: string, ended: EndedSession): EndedSession {
    return { ...ended, pendingNotice: this.pendingNotice(deviceId, ended) };
  }

  private publishCompleteRoster(
    connection: AgentConnection,
    replacement?: ReturnType<typeof parseSessionList>,
  ): void {
    const { id } = connection;
    const previous = this.rosters.get(id);
    const revision = this.advanceSessionRevision(id);

    if (replacement) {
      connection.roster = {
        live: new Map(replacement.sessions.map((row) => [row.id, { row, revision }])),
        ended: new Map(replacement.ended.map((session) => [session.id, session])),
      };
    }

    const { roster } = connection;

    for (const [sessionId, session] of roster.live) {
      const prior = previous?.live.get(sessionId);

      if (prior?.row.workspaceId === session.row.workspaceId) {
        session.programView = prior.programView;
        session.noticeView = prior.noticeView;
      }

      session.revision = revision;
    }

    for (const report of this.reports.values()) {
      if (report.deviceId !== id) {
        continue;
      }

      const { sessionId, workspaceId } = report;
      const live = roster.live.get(sessionId);
      const ended = roster.ended.get(sessionId);

      if (live?.row.workspaceId !== workspaceId && ended?.workspaceId !== workspaceId) {
        this.clearReport(report);
      }
    }

    this.rosters.set(id, roster);
    connection.sessionsReady = true;
    this.broadcastDevices();
  }

  private acceptList(
    connection: AgentConnection,
    scope: NonNullable<Pending["sessionList"]>,
    value: unknown,
  ): ReturnType<typeof parseSessionList> {
    const { sessions, ended } = parseSessionList(value);

    if (scope === "device") {
      this.publishCompleteRoster(connection, { sessions, ended });
    }

    return {
      sessions: sessions.map((session) => ({
        ...session,
        pendingNotice: this.pendingNotice(connection.id, session),
      })),
      ended,
    };
  }

  roster(deviceId: string): SessionRoster {
    const roster: SessionRoster = {
      epoch: this.sessionEpoch,
      revision: this.sessionRevisions.get(deviceId) ?? 0,
    };

    const known = this.rosters.get(deviceId);

    if (known) {
      roster.sessions = [...known.live.values()].map((session) => ({
        id: session.row.id,
        workspaceId: session.row.workspaceId,
        revision: session.revision,
        ...this.sessionInfo(deviceId, session),
      }));

      roster.ended = [...known.ended.values()].map((ended) => this.endedInfo(deviceId, ended));
      if (!this.agents.get(deviceId)?.sessionsReady) {
        roster.stale = true;
      }
    }

    return roster;
  }

  private publishSession(deviceId: string, event: SessionChange, revision: number): void {
    for (const browser of this.browsers) {
      if (permitsDevice(browser.login, deviceId)) {
        this.send(browser.socket, { ...event, deviceId, revision });
      }
    }
  }

  private updateSession(connection: AgentConnection, event: SessionChange): void {
    const { id, roster } = connection;
    const { sessionId, workspaceId, info, ended } = event;
    const revision = this.advanceSessionRevision(id);

    if (info) {
      const previous = roster.live.get(sessionId);
      const row: SessionRow = { ...info, id: sessionId, workspaceId };

      const session: SessionObservation =
        previous?.row.workspaceId === workspaceId
          ? { ...previous, row, revision }
          : { row, revision };

      roster.live.set(sessionId, session);
      event.info = this.sessionInfo(id, session);
    } else {
      roster.live.delete(sessionId);
    }

    if (ended) {
      roster.ended.set(sessionId, ended);
      event.ended = this.endedInfo(id, ended);
    } else {
      roster.ended.delete(sessionId);
    }

    if (!connection.sessionsReady) {
      return;
    }

    if (!info && !ended) {
      const report = this.reports.get(reportKey({ deviceId: id, workspaceId, sessionId }));

      if (report) {
        this.clearReport(report);
      }
    }

    this.publishSession(id, event, revision);
  }

  private broadcastStatus(deviceId: string, session: SessionObservation): void {
    const { id: sessionId, workspaceId } = session.row;

    session.revision = this.advanceSessionRevision(deviceId);

    this.publishSession(
      deviceId,
      {
        type: "sessions.changed",
        workspaceId,
        sessionId,
        info: this.sessionInfo(deviceId, session),
      },
      session.revision,
    );
  }

  private publishNoticeChange({ deviceId, workspaceId, sessionId }: Report): void {
    const roster = this.rosters.get(deviceId);
    const session = roster?.live.get(sessionId);

    if (session?.row.workspaceId === workspaceId) {
      this.broadcastStatus(deviceId, session);

      return;
    }

    const ended = roster?.ended.get(sessionId);

    if (ended?.workspaceId === workspaceId) {
      this.publishSession(
        deviceId,
        {
          type: "sessions.changed",
          workspaceId,
          sessionId,
          info: null,
          ended: this.endedInfo(deviceId, ended),
        },
        this.advanceSessionRevision(deviceId),
      );
    }
  }

  viewSession(target: {
    deviceId: string;
    workspaceId: string;
    sessionId: string;
    reportIds: string[];
    viewed: ReportView["viewed"];
  }): void {
    const { deviceId, workspaceId, sessionId, reportIds, viewed } = target;
    const session = this.rosters.get(deviceId)?.live.get(sessionId);

    if (session?.row.workspaceId !== workspaceId) {
      return;
    }

    const { status } = session.row;
    const pendingNotice = this.pendingNotice(deviceId, session.row);
    let changed = false;

    for (const reportId of terminalReminderIds({ status, pendingNotice })) {
      if (!reportIds.includes(reportId)) {
        continue;
      }

      const field = reportId === status?.reportId ? "programView" : "noticeView";
      const previous = session[field];

      if (previous?.reportId === reportId) {
        if (previous.viewed === "visited" || previous.viewed === viewed) {
          continue;
        }
      }

      session[field] = { reportId, viewed };
      changed = true;
    }

    if (changed) {
      this.broadcastStatus(deviceId, session);
    }
  }

  devices(login?: Login, options?: { sessions: boolean }): Device[] {
    return this.store
      .devices()
      .filter((device) => !login || permitsDevice(login, device.id))
      .map((device) => {
        const connection = this.agents.get(device.id);
        const known: Device = { ...device, release: this.releases.get(device.id) };

        if (options?.sessions) {
          known.roster = this.roster(device.id);
        }

        if (!connection) {
          return known;
        }

        return {
          ...known,
          status: "online" as const,
          snapshot: connection.snapshot,
          editorBytes: connection.editorBytes,
          environment: connection.environment,
        };
      });
  }

  private recordAgentVersion(id: string, version: string | null): void {
    this.releases.set(id, {
      agentVersion: version,
      serverVersion: appVersion,
      observedAt: new Date().toISOString(),
    });
  }

  observeAndRequireAgentVersion(id: string, version: string | null): void {
    if (!this.agents.has(id)) {
      const previous = this.releases.get(id);

      this.recordAgentVersion(id, version);
      if (previous?.agentVersion !== version) {
        this.broadcastDevices();
      }
    }

    requireVersion(version, "agent");
  }

  unavailableError(id: string) {
    const release = this.releases.get(id);

    if (release && release.agentVersion !== appVersion) {
      return versionMismatch(release.agentVersion, "agent");
    }

    return new AppError("offline", "Device offline");
  }

  private broadcastDevices(): void {
    if (this.browsers.size === 0) {
      return;
    }

    const devices = this.devices(undefined, { sessions: true });

    for (const browser of this.browsers) {
      this.send(browser.socket, {
        type: "devices.changed",
        devices: devices.filter((device) => permitsDevice(browser.login, device.id)),
      });
    }
  }

  taskSummaries(login: Login, deviceId?: string): DeviceTaskSummary[] {
    const summaries: DeviceTaskSummary[] = [];

    for (const device of this.store.devices()) {
      if (deviceId !== undefined && device.id !== deviceId) {
        continue;
      }

      if (!permitsDevice(login, device.id)) {
        continue;
      }

      const snapshot = this.agents.get(device.id)?.taskSnapshot;

      if (snapshot) {
        summaries.push({ deviceId: device.id, snapshot });
      }
    }

    return summaries;
  }

  notify(loginId: string, event: BrowserEvent) {
    for (const browser of this.browsers) {
      if (browser.login.id === loginId) {
        this.send(browser.socket, event);
      }
    }
  }

  acceptAgent(id: string, socket: WebSocket): void {
    const connection: AgentConnection = {
      id,
      connectionId: randomUUID(),
      socket,
      roster: { live: new Map(), ended: new Map() },
      sessionsReady: false,
    };

    this.handshakes.add(connection);
    heartbeat(socket);

    const helloTimeout = setTimeout(() => {
      this.handshakes.delete(connection);
      socket.close(1008, "hello_timeout");
    }, helloDeadlineMs);

    socket.on("message", (data, binary) => {
      try {
        if (binary) {
          throw new AppError("invalid_argument", "Expected JSON control frame");
        }

        const message = record(JSON.parse(data.toString()));

        if (socket.readyState !== WebSocket.OPEN) {
          return;
        }

        if (!this.handshakes.has(connection) && this.agents.get(id) !== connection) {
          return;
        }

        const type = message.type as AgentControlMessage["type"];

        if (type === "hello") {
          if (connection.snapshot) {
            throw new AppError("unsupported", "Invalid hello");
          }

          const online = Object.assign(connection, parseHello(message));

          clearTimeout(helloTimeout);
          this.handshakes.delete(connection);
          const previous = this.agents.get(id);

          if (previous) {
            this.dropAgent(previous);
            previous.socket.close(controlCloseCodes.connectionReplaced, "connection_replaced");
          }

          this.agents.set(id, online);

          this.recordAgentVersion(id, appVersion);
          this.store.recordConnectedDevice(id, online.snapshot);

          this.send(socket, {
            type: "welcome",
            connectionId: connection.connectionId,
            serverVersion: appVersion,
          } satisfies ServerControlMessage);

          this.broadcastDevices();
          this.updateWatch(id);

          return;
        }

        if (!connection.snapshot) {
          throw new AppError("invalid_argument", "hello required");
        }

        switch (type) {
          case "metadata.snapshot": {
            const snapshot = checkMetadata(message.snapshot);

            if (snapshot.revision > connection.snapshot.revision) {
              connection.snapshot = snapshot;
              this.store.saveSnapshot(id, snapshot);
              this.updateWatch(id);
              this.broadcastDevices();
            }

            break;
          }

          case "tasks.snapshot": {
            const snapshot = projectTaskSnapshot(message);

            if (
              connection.taskSnapshot === undefined ||
              snapshot.revision > connection.taskSnapshot.revision
            ) {
              connection.taskSnapshot = snapshot;
              for (const browser of this.browsers) {
                if (permitsDevice(browser.login, id)) {
                  this.send(browser.socket, {
                    type: "tasks.changed",
                    deviceId: id,
                  } satisfies BrowserEvent);
                }
              }
            }

            break;
          }

          case "rpc.result": {
            const reply = record(message.reply);
            const requestId = string(reply.id, "request id", 128);
            const pending = this.pending.get(requestId);

            if (pending?.connection === connection) {
              const checked = checkReply(reply);

              if (pending.sessionList && checked.outcome === "succeeded") {
                checked.result = this.acceptList(connection, pending.sessionList, checked.result);
              }

              this.pending.delete(requestId);
              pending.resolve(checked);
            }

            break;
          }

          case "terminal.notice": {
            const received = parseTerminalNotice(message);

            this.reportTime = Math.max(Date.now(), this.reportTime + 1);

            const event: BrowserEvent = {
              receivedAt: this.reportTime,
              deviceId: id,
              ...received,
            };

            if (
              Buffer.byteLength(received.notice.title) > terminalNoticeTitleBytes ||
              Buffer.byteLength(received.notice.body) > terminalNoticeBodyBytes
            ) {
              console.error(`Terminal report dropped for ${id}: notice exceeds limit`);
              break;
            }

            const text = encodeControl(event);

            if (text === undefined) {
              console.error(`Terminal report dropped for ${id}: control message exceeds limit`);
              break;
            }

            if (retainsNotice(event.notice)) {
              this.reports.set(reportKey(event), event);
              this.publishNoticeChange(event);
            }

            for (const browser of this.browsers) {
              if (!permitsDevice(browser.login, id)) {
                continue;
              }

              if (!this.sendEncoded(browser.socket, text)) {
                console.error(`Terminal report dropped for ${id}: browser unavailable`);
              }
            }

            break;
          }

          case "request.progress": {
            const requestId = string(message.id);
            const pending = this.pending.get(requestId);

            if (pending?.connection === connection) {
              const progress = parseRequestProgress(message);

              pending.completedItems = progress.completedItems;

              this.notify(pending.loginId, {
                type: "request.progress",
                id: requestId,
                deviceId: id,
                ...progress,
              });
            }

            break;
          }

          case "sessions.ready": {
            this.publishCompleteRoster(connection);
            break;
          }

          case "sessions.changed": {
            this.updateSession(connection, parseSessionChange(message));
            break;
          }

          case "workspace.changed": {
            const event = parseWorkspaceEvent(type, message);

            for (const browser of this.browsers) {
              if (
                browser.targets.some(
                  (t) => t.deviceId === id && t.workspaceId === event.workspaceId,
                )
              ) {
                this.send(browser.socket, { ...event, deviceId: id });
              }
            }

            break;
          }

          default:
            void (type satisfies never);

            return;
        }
      } catch (error) {
        serverError(error);
        socket.close(1008, "invalid_control_message");
      }
    });

    socket.on("close", () => {
      clearTimeout(helloTimeout);
      this.handshakes.delete(connection);
      this.dropAgent(connection);
    });
  }

  private dropAgent(connection: AgentConnection) {
    if (this.agents.get(connection.id) !== connection) {
      return;
    }

    this.agents.delete(connection.id);
    this.advanceSessionRevision(connection.id);
    for (const [id, pending] of this.pending) {
      if (pending.connection === connection) {
        this.pending.delete(id);

        pending.resolve({
          id,
          outcome: "unknown",
          error: {
            code: "offline",
            message: "Device connection lost; operation outcome is unknown",
            details: pending.completedItems
              ? { completedItems: pending.completedItems }
              : undefined,
          },
        });
      }
    }

    this.channels.cancelConnection(connection, new AppError("offline", "Device connection lost"));
    this.broadcastDevices();
  }

  activateReport(deviceId: string, workspaceId: string, sessionId: string, noticeId: string): void {
    const current = this.reports.get(reportKey({ deviceId, workspaceId, sessionId }));

    if (current?.noticeId === noticeId) {
      this.clearReport(current);
      this.publishNoticeChange(current);
    }
  }

  private clearReport(report: Report) {
    this.reports.delete(reportKey(report));
    const { deviceId, workspaceId, sessionId, noticeId } = report;

    for (const browser of this.browsers) {
      if (permitsDevice(browser.login, deviceId)) {
        this.send(browser.socket, {
          type: "notice.cleared",
          deviceId,
          workspaceId,
          sessionId,
          noticeId,
        });
      }
    }
  }

  private syncReports(browser: Browser) {
    if (browser.syncing) {
      return;
    }

    browser.syncing = true;
    this.send(browser.socket, { type: "notices.reset" });
    const keys = [...this.reports.keys()];
    let cursor = 0;

    const next = () => {
      while (cursor < keys.length) {
        const report = this.reports.get(keys[cursor++]!);

        if (!report || !permitsDevice(browser.login, report.deviceId)) {
          continue;
        }

        if (!controlWritable(browser.socket)) {
          browser.syncing = false;

          return;
        }

        // Reports were size-checked before entering the table; this callback paces the replay.
        browser.socket.send(JSON.stringify(report), (error) => {
          if (error) {
            browser.syncing = false;
            console.error(error);
            browser.socket.close(1011, "snapshot_send_failed");
          } else {
            next();
          }
        });

        return;
      }

      browser.syncing = false;
    };

    next();
  }

  acceptBrowser(socket: WebSocket, login: Login): void {
    const browser: Browser = { socket, login, targets: [] };

    this.browsers.add(browser);
    heartbeat(socket);

    this.send(socket, {
      type: "devices.changed",
      devices: this.devices(login, { sessions: true }),
    } satisfies BrowserEvent);

    this.syncReports(browser);

    socket.on("message", (data, binary) => {
      try {
        if (binary) {
          throw new Error("Expected JSON");
        }

        const message = record(JSON.parse(data.toString()));

        if (socket.readyState !== WebSocket.OPEN) {
          return;
        }

        if (message.type === "ping") {
          return this.send(socket, { type: "pong" });
        }

        if (message.type === "notices.sync") {
          return this.syncReports(browser);
        }

        if (
          message.type !== "watch.set" ||
          !Array.isArray(message.targets) ||
          message.targets.length > watchTargetLimit
        ) {
          throw new Error("Invalid watch");
        }

        const previous = browser.targets;

        browser.targets = message.targets.map((value) => {
          const item = record(value);
          const deviceId = string(item.deviceId);

          requireDevice(login, deviceId);

          return { deviceId, ...parseWatchTarget(item) };
        });

        for (const id of new Set([...previous, ...browser.targets].map((t) => t.deviceId))) {
          this.updateWatch(id);
        }
      } catch {
        socket.close(1008, "invalid_event_message");
      }
    });

    socket.on("close", () => {
      browser.syncing = false;
      this.browsers.delete(browser);
      for (const deviceId of new Set(browser.targets.map((target) => target.deviceId))) {
        this.updateWatch(deviceId);
      }
    });
  }

  private updateWatch(deviceId: string) {
    const connection = this.agents.get(deviceId);

    if (!connection) {
      return;
    }

    const workspaceIds = new Set(connection.snapshot.workspaces.map((workspace) => workspace.id));
    const targets = new Map<string, WatchTarget>();

    for (const browser of this.browsers) {
      for (const { deviceId: device, ...target } of browser.targets) {
        if (device === deviceId && workspaceIds.has(target.workspaceId)) {
          targets.set(JSON.stringify(target), target);
        }
      }
    }

    const watches = encodeControl({ type: "watch.set", targets: [...targets.values()] });

    if (watches) {
      this.sendEncoded(connection.socket, watches);
    } else {
      // Combining individually valid browser messages can exceed the agent's frame limit.
      console.error("Workspace watches exceed the control message limit for device", deviceId);
      this.send(connection.socket, { type: "watch.set", targets: [] });
    }
  }

  rpc(
    deviceId: string,
    login: Login,
    requestId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<Reply> {
    const write = isWriteRpc(method);
    const request = { id: requestId, loginId: login.id, deviceId, method };

    if (write) {
      const original = this.receipts.lookup(request);

      if (original) {
        return original;
      }
    }

    const connection = this.agents.get(deviceId);

    if (!connection) {
      throw this.unavailableError(deviceId);
    }

    if (this.pending.has(requestId)) {
      throw new AppError("conflict", "Request ID already exists");
    }

    const waiting = method === "sessions.wait";

    const occupied = [...this.pending.values()].filter(
      (pending) => pending.connection === connection && pending.waiting === waiting,
    );

    if (occupied.length >= limits.pendingRequestsPerDevice) {
      throw new AppError("busy", "Too many pending requests for this device");
    }

    const message = {
      type: "rpc.request",
      id: requestId,
      method,
      params,
    } satisfies ServerControlMessage;

    const text = encodeControl(message);

    if (text === undefined) {
      throw new AppError("limit_exceeded", "Request exceeds the size limit");
    }

    const { promise, resolve } = write ? this.receipts.register(request) : pendingReply();

    let sessionList: Pending["sessionList"];

    if (method === "sessions.list") {
      sessionList = params.workspaceId === undefined ? "device" : "workspace";
    }

    this.pending.set(requestId, {
      loginId: login.id,
      connection,
      waiting,
      sessionList,
      resolve,
    });

    this.sendEncoded(connection.socket, text);

    return promise;
  }

  cancel(deviceId: string, requestId: string, loginId: string) {
    const pending = this.pending.get(requestId);

    if (!pending || pending.loginId !== loginId || pending.connection.id !== deviceId) {
      return false;
    }

    this.send(pending.connection.socket, {
      type: "rpc.cancel",
      id: requestId,
    } satisfies ServerControlMessage);

    return true;
  }

  logout(loginId: string) {
    this.store.logout(loginId);
    this.closeLogin(loginId);
  }

  revokeCredential(id: string) {
    const revoked = this.store.revokeCredential(id);

    if (revoked) {
      this.closeLogin(id);
    }

    return revoked;
  }

  private closeLogin(loginId: string) {
    this.receipts.forget({ loginId });
    this.channels.cancelLogin(loginId, new AppError("unauthenticated", "Login session ended"));
    for (const browser of this.browsers) {
      if (browser.login.id === loginId) {
        browser.socket.close(controlCloseCodes.accessRevoked, "session_expired");
      }
    }

    for (const [id, pending] of this.pending) {
      if (pending.loginId === loginId) {
        this.cancel(pending.connection.id, id, loginId);
      }
    }
  }

  bind(code: string, name: string) {
    const identity = this.store.bind(code, name);

    this.broadcastDevices();

    return identity;
  }

  renameDevice(deviceId: string, name: string) {
    this.store.renameDevice(deviceId, name);
    this.broadcastDevices();
  }

  deleteDevice(deviceId: string) {
    this.store.deleteDevice(deviceId);
    this.receipts.forget({ deviceId });
    for (const report of this.reports.values()) {
      if (report.deviceId === deviceId) {
        this.clearReport(report);
      }
    }

    this.releases.delete(deviceId);
    for (const candidate of this.handshakes) {
      if (candidate.id === deviceId) {
        this.handshakes.delete(candidate);
        candidate.socket.close(controlCloseCodes.accessRevoked, "device_deleted");
      }
    }

    const connection = this.agents.get(deviceId);

    if (connection) {
      this.dropAgent(connection);
      connection.socket.close(controlCloseCodes.accessRevoked, "device_deleted");
    } else {
      this.broadcastDevices();
    }

    this.sessionRevisions.delete(deviceId);
    this.rosters.delete(deviceId);
  }

  close() {
    this.channels.close();
    clearInterval(this.expiry);
    for (const browser of this.browsers) {
      browser.socket.terminate();
    }

    for (const candidate of this.handshakes) {
      candidate.socket.terminate();
    }

    this.handshakes.clear();
    for (const connection of [...this.agents.values()]) {
      this.dropAgent(connection);
      connection.socket.terminate();
    }
  }
}
