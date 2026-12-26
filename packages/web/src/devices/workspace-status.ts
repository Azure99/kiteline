import { useEffect, useRef, useState } from "react";
import type { Device, ProgramStatusSummary, Session } from "@kiteline/shared/protocol";
import {
  unconfirmedTerminalCreation,
  type UnconfirmedTerminalCreation,
} from "@kiteline/shared/protocol/client";
import { ApiError, rpc } from "../lib/api";
import {
  readController,
  type ReadController,
  type ReadHandle,
  type ReadOptions,
  type ReadSnapshot,
} from "../lib/read-controller";
import { browserConnection, type BrowserConnection } from "../lib/browser-connection";
import type { ReceivedReport } from "../terminal/reports";

export interface TerminalStatus {
  deviceId: string;
  workspaceId: string;
  sessionId: string;
  name: string;
  summary?: ProgramStatusSummary;
  current: boolean;
  report?: ReceivedReport;
  read?: SessionReadPrerequisite;
}

export interface SessionReadPrerequisite {
  handle: ReadHandle;
  current(workspaceId: string, sessionId: string): boolean;
  register<T>(workspaceId: string, sessionId: string, options: ReadOptions<T>): ReadHandle;
  update<T>(
    handle: ReadHandle,
    workspaceId: string,
    sessionId: string,
    options: ReadOptions<T>,
  ): void;
  forget(handle: ReadHandle): void;
}

export interface WorkspaceStatus {
  device?: Device;
  terminals: TerminalStatus[];
  stale: boolean;
  offline: boolean;
}

export interface DeviceSessions {
  sessions: Session[];
  loaded: boolean;
  valid: boolean;
  usableAsCurrent: boolean;
  snapshot?: ReadSnapshot;
  error?: unknown;
  read?: DeviceSessionState;
}

export interface SessionCreation {
  session?: Session;
  error?: unknown;
}

const sessionRefreshIntervalMs = 15_000;

interface SessionDependency {
  workspaceId: string;
  sessionId: string;
  updateEnabled(current: boolean): void;
}

export class DeviceSessionState implements SessionReadPrerequisite {
  readonly handle: ReadHandle;
  sessions: Session[] = [];
  loaded: boolean = false;
  private listeners = new Set<() => void>();
  private visibleObservers = new Set<object>();
  private refreshTimer?: ReturnType<typeof setInterval>;
  private dependencies = new Map<ReadHandle, SessionDependency>();
  private stopSubscription?: () => void;
  private stopConnectionSubscription?: () => void;

  constructor(
    readonly deviceId: string,
    private controller: ReadController = readController,
    private connection: BrowserConnection = browserConnection,
  ) {
    this.handle = controller.register(this.options({ enabled: false }));
    this.subscribeSource();
    this.updateConnection();
  }

  private subscribeSource(): void {
    this.stopSubscription ??= this.handle.subscribe(() => {
      this.synchronizeDependencies();
      this.publish();
    });

    this.stopConnectionSubscription ??= this.connection.subscribe(this.updateConnection);
  }

  private updateConnection = (): void => {
    const connection = this.connection.snapshot();
    const device = connection.devices?.find((entry) => entry.id === this.deviceId);
    const enabled = device?.status === "online";

    if (connection.status === "connected" && this.handle.enabled === enabled) {
      // The opened event starts reads after every prerequisite has been invalidated.
      this.handle.prepareConnectionUpdate(this.options({ enabled }));
    } else {
      this.updateEnabled({ enabled });
    }

    this.publish();
  };

  view(): DeviceSessions {
    const snapshot = this.handle.snapshot();
    const connection = this.connection.snapshot();
    const device = connection.devices?.find((entry) => entry.id === this.deviceId);

    return {
      sessions: this.sessions,
      loaded: this.loaded,
      valid: snapshot.valid,
      usableAsCurrent:
        snapshot.valid && connection.status === "connected" && device?.status === "online",
      snapshot,
      error: snapshot.error,
      read: this,
    };
  }

  private options({ enabled }: { enabled: boolean }): ReadOptions<{ sessions: Session[] }> {
    return {
      enabled,
      dependencies: [this.deviceId, this.connection.snapshot().connectionGeneration ?? 0],
      resource: this,
      read: ({ signal }) => rpc(this.deviceId, "sessions.list", {}, signal),
      receive: ({ sessions }) => {
        this.sessions = sessions;
        this.loaded = true;
        this.synchronizeDependencies();
        this.publish();
      },
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);

    return () => this.listeners.delete(listener);
  }

  private publish(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private mergeSession(session: Session): void {
    const exists = this.sessions.some((item) => item.id === session.id);

    this.sessions = exists
      ? this.sessions.map((item) => (item.id === session.id ? session : item))
      : [...this.sessions, session];

    this.synchronizeDependencies();
    this.publish();
  }

  private removeSession(sessionId: string): void {
    this.sessions = this.sessions.filter((session) => session.id !== sessionId);
    this.synchronizeDependencies();
    this.publish();
  }

  async createSession(workspaceId: string, shortcutId?: string): Promise<SessionCreation> {
    const finish = this.handle.beginWrite();
    const result: SessionCreation = {};

    try {
      result.session = await rpc(this.deviceId, "sessions.create", { workspaceId, shortcutId });
    } catch (error) {
      result.error = error;
      const creation: UnconfirmedTerminalCreation | undefined = unconfirmedTerminalCreation(error);

      if (error instanceof ApiError && creation) {
        try {
          const confirmation = await rpc(this.deviceId, "sessions.list", { workspaceId });

          result.session = confirmation.sessions.find(
            (session: Session): boolean => session.id === creation.sessionId,
          );
        } catch (confirmationError) {
          const reason =
            confirmationError instanceof Error
              ? confirmationError.message
              : String(confirmationError);

          result.error = new ApiError(
            error.code,
            `${error.message}; session confirmation failed: ${reason}`,
            error.outcome,
            error.details,
            error.result,
          );
        }
      }
    } finally {
      const session = result.session;

      if (session) {
        finish.commit(() => this.mergeSession(session));
      }

      void finish();
    }

    return result;
  }

  async changeSession(
    workspaceId: string,
    change:
      | { kind: "rename"; sessionId: string; name: string }
      | { kind: "end"; sessionId: string },
  ): Promise<void> {
    const finish = this.handle.beginWrite();

    try {
      if (change.kind === "rename") {
        const session = await rpc(this.deviceId, "sessions.rename", {
          workspaceId,
          sessionId: change.sessionId,
          name: change.name,
        });

        finish.commit(() => this.mergeSession(session));
      } else {
        await rpc(this.deviceId, "sessions.end", { workspaceId, sessionId: change.sessionId });
        finish.commit(() => this.removeSession(change.sessionId));
      }
    } finally {
      void finish();
    }
  }

  observeVisible(): () => void {
    const observer = {};

    this.visibleObservers.add(observer);
    this.refreshTimer ??= setInterval(this.handle.queueRefresh, sessionRefreshIntervalMs);

    return () => {
      this.visibleObservers.delete(observer);
      if (this.visibleObservers.size > 0) {
        return;
      }

      clearInterval(this.refreshTimer);
      this.refreshTimer = undefined;
    };
  }

  updateEnabled({ enabled }: { enabled: boolean }): void {
    this.subscribeSource();
    this.handle.update(this.options({ enabled }));
  }

  current(workspaceId: string, sessionId: string): boolean {
    if (!this.handle.snapshot().valid) {
      return false;
    }

    return this.sessions.some(
      (session) =>
        session.workspaceId === workspaceId &&
        session.id === sessionId &&
        session.webStatus === "available",
    );
  }

  private synchronizeDependencies(): void {
    for (const dependency of this.dependencies.values()) {
      dependency.updateEnabled(this.current(dependency.workspaceId, dependency.sessionId));
    }
  }

  private rememberDependency<T>(
    handle: ReadHandle,
    workspaceId: string,
    sessionId: string,
    options: ReadOptions<T>,
  ): void {
    this.dependencies.set(handle, {
      workspaceId,
      sessionId,
      updateEnabled: (current) =>
        handle.update({ ...options, enabled: options.enabled && current }),
    });
  }

  register<T>(workspaceId: string, sessionId: string, options: ReadOptions<T>): ReadHandle {
    const handle = this.controller.register({ ...options, enabled: false });

    if (options.enabled) {
      this.update(handle, workspaceId, sessionId, options);
    }

    return handle;
  }

  update<T>(
    handle: ReadHandle,
    workspaceId: string,
    sessionId: string,
    options: ReadOptions<T>,
  ): void {
    this.rememberDependency(handle, workspaceId, sessionId, options);
    handle.update({ ...options, enabled: options.enabled && this.current(workspaceId, sessionId) });
  }

  forget(handle: ReadHandle): void {
    this.dependencies.delete(handle);
    handle.detach();
  }

  dispose(): void {
    this.stopSubscription?.();
    this.stopSubscription = undefined;
    this.stopConnectionSubscription?.();
    this.stopConnectionSubscription = undefined;
    this.handle.detach();
    clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
    this.visibleObservers.clear();
    this.listeners.clear();
    for (const handle of this.dependencies.keys()) {
      handle.detach();
    }
  }
}

interface DeviceSessionReader {
  state: DeviceSessionState;
  unsubscribe(): void;
}

/** Reads session summaries without expanding workspace file or Git watches. */
export function useDeviceSessions(devices: Device[]): Record<string, DeviceSessions> {
  const deviceIds = devices
    .map((device) => device.id)
    .sort()
    .join(",");

  const readers = useRef(new Map<string, DeviceSessionReader>());
  const [lists, setLists] = useState<Record<string, DeviceSessionState>>({});

  useEffect(() => {
    const active = readers.current;

    return () => {
      for (const reader of active.values()) {
        reader.unsubscribe();
        reader.state.dispose();
      }

      active.clear();
    };
  }, []);

  useEffect(() => {
    const active = readers.current;
    const ids = new Set(deviceIds ? deviceIds.split(",") : []);

    for (const [id, reader] of active) {
      if (ids.has(id)) {
        continue;
      }

      reader.unsubscribe();
      reader.state.dispose();
      active.delete(id);
    }

    for (const deviceId of ids) {
      let reader = active.get(deviceId);

      if (!reader) {
        const state = new DeviceSessionState(deviceId);

        reader = {
          state,
          unsubscribe: state.subscribe(() => {
            setLists((previous) => ({ ...previous, [deviceId]: state }));
          }),
        };

        active.set(deviceId, reader);
      }
    }

    setLists((previous) =>
      Object.fromEntries(Object.entries(previous).filter(([id]) => ids.has(id))),
    );

    const changed = (event: WindowEventMap["kiteline:event"]) => {
      const message = event.detail;

      if (message.type === "sessions.changed") {
        active.get(message.deviceId)?.state.handle.queueRefresh();
      }
    };

    window.addEventListener("kiteline:event", changed);

    return () => window.removeEventListener("kiteline:event", changed);
  }, [deviceIds]);

  const ids = new Set([...Object.keys(lists), ...readers.current.keys()]);

  return Object.fromEntries(
    [...ids].map((id): [string, DeviceSessions] => {
      const reader = readers.current.get(id)?.state;

      return [
        id,
        reader?.view() ?? {
          sessions: [],
          loaded: false,
          valid: false,
          usableAsCurrent: false,
        },
      ];
    }),
  );
}

/** Badge buckets in display order; terminals in a list follow the same order. */
export const badgeBuckets = ["error", "blocked", "done", "working"] as const;
export type BadgeBucket = (typeof badgeBuckets)[number];

type State = ProgramStatusSummary["states"][number];

/** A wait or an error leads until the program clears it. */
export const isOpen = (state: State | undefined) => state === "error" || state === "blocked";

/**
 * The state a terminal shows, from states listed newest first: the newest open wait or error,
 * otherwise the root then the newest non-idle state. The list's lead record follows the same rule.
 */
export function leadState(summary?: ProgramStatusSummary) {
  if (!summary) {
    return;
  }

  const { states, rootState } = summary;
  const activeRoot = rootState === "idle" ? undefined : rootState;

  return states.find(isOpen) ?? activeRoot ?? states.find((state) => state !== "idle");
}

/**
 * Each terminal counts once, in the state its list row shows. An unread notification selects
 * "done" only when the program reports no non-idle state.
 */
export function terminalBucket(terminal: TerminalStatus): BadgeBucket | undefined {
  return leadState(terminal.summary) ?? (terminal.report && "done");
}

export function badgeCounts(status: WorkspaceStatus) {
  const counts = Object.fromEntries(badgeBuckets.map((bucket) => [bucket, 0])) as Record<
    BadgeBucket,
    number
  >;

  for (const terminal of status.terminals) {
    const bucket = terminalBucket(terminal);

    if (bucket) {
      counts[bucket]++;
    }
  }

  return counts;
}

export function reminderTerminals(
  statuses: ReadonlyMap<string, WorkspaceStatus>,
): TerminalStatus[] {
  return [...statuses.values()].flatMap((status) =>
    status.offline
      ? []
      : status.terminals.filter(
          (terminal) => terminal.report || isOpen(leadState(terminal.summary)),
        ),
  );
}

export function nextReminder(
  terminals: readonly TerminalStatus[],
  current: { deviceId?: string; workspaceId?: string; sessionId?: string },
): TerminalStatus | undefined {
  const index = terminals.findIndex(
    (terminal) =>
      terminal.deviceId === current.deviceId &&
      terminal.workspaceId === current.workspaceId &&
      terminal.sessionId === current.sessionId,
  );

  return terminals[(index + 1) % terminals.length];
}

export function workspaceStatuses(
  devices: Device[],
  lists: Record<string, Pick<DeviceSessions, "sessions" | "usableAsCurrent" | "read">>,
  reports: ReceivedReport[],
): Map<string, WorkspaceStatus> {
  const result = new Map<string, WorkspaceStatus>();

  for (const device of devices) {
    const list = lists[device.id];
    const offline = device.status !== "online";
    const stale = offline || !list?.usableAsCurrent;

    for (const workspace of device.snapshot?.workspaces ?? []) {
      const terminals: TerminalStatus[] = [];

      const workspaceReports = reports.filter(
        (report) => report.deviceId === device.id && report.workspaceId === workspace.id,
      );

      for (const session of list?.sessions ?? []) {
        if (session.workspaceId !== workspace.id) {
          continue;
        }

        const report = workspaceReports.find((item) => item.sessionId === session.id);

        if (!session.programStatus?.states.length && !report) {
          continue;
        }

        terminals.push({
          deviceId: device.id,
          workspaceId: workspace.id,
          sessionId: session.id,
          name: session.name,
          summary: session.programStatus,
          current: !stale && session.webStatus === "available",
          report,
          read: list?.read,
        });
      }

      for (const report of workspaceReports) {
        if (!terminals.some((terminal) => terminal.sessionId === report.sessionId)) {
          terminals.push({ ...report, current: false, report });
        }
      }

      if (!terminals.length) {
        continue;
      }

      const rank = (terminal: TerminalStatus) => {
        const bucket = terminalBucket(terminal);

        return bucket ? badgeBuckets.indexOf(bucket) : badgeBuckets.length;
      };

      terminals.sort((a, b) => rank(a) - rank(b));

      result.set(`${device.id}/${workspace.id}`, {
        device,
        terminals,
        stale:
          stale ||
          terminals.some((terminal) => terminal.summary?.states.length && !terminal.current),
        offline,
      });
    }
  }

  return result;
}
