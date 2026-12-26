import type { Device, ProgramStatusSummary, SessionRoster } from "@kiteline/shared/protocol";
import type { BrowserConnectionSnapshot } from "../lib/browser-connection";
import type { ReceivedReport } from "../terminal/reports";

export interface TerminalStatus {
  deviceId: string;
  workspaceId: string;
  sessionId: string;
  name: string;
  summary?: ProgramStatusSummary;
  current: boolean;
  report?: ReceivedReport;
  revision?: number;
}

export interface WorkspaceStatus {
  device?: Device;
  terminals: TerminalStatus[];
  stale: boolean;
  offline: boolean;
}

export interface DeviceSessions {
  sessions: NonNullable<SessionRoster["sessions"]>;
  loaded: boolean;
  valid: boolean;
  usableAsCurrent: boolean;
}

export function deviceSessions(
  connection: BrowserConnectionSnapshot,
): Record<string, DeviceSessions> {
  const result: Record<string, DeviceSessions> = {};

  for (const { id, status } of connection.devices ?? []) {
    const roster = connection.rosters?.[id];
    const valid = roster?.valid ?? false;

    result[id] = {
      sessions: roster?.sessions ?? [],
      loaded: roster?.sessions !== undefined,
      valid,
      usableAsCurrent: valid && status === "online" && connection.status === "connected",
    };
  }

  return result;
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
export function leadState(summary?: ProgramStatusSummary): BadgeBucket | undefined {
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
  lists: Record<string, Pick<DeviceSessions, "sessions" | "usableAsCurrent">>,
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
          revision: session.revision,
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
