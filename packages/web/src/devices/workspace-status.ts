import {
  reportKey,
  type Device,
  type EndedSession,
  type ProgramStatusSummary,
  type SessionInfo,
  type SessionRoster,
  type TerminalReport,
} from "@kiteline/shared/protocol";
import type { BrowserConnectionSnapshot } from "../lib/browser-connection";
import type { TerminalTarget } from "../terminal/display";

export interface TerminalStatus
  extends TerminalTarget,
    Pick<SessionInfo, "status" | "viewed" | "reminder" | "pendingNotice"> {
  name: string;
  deviceName: string;
  workspaceName: string;
  summary?: ProgramStatusSummary;
  current: boolean;
  ended?: EndedSession;
  cleanupPending?: true;
}

export interface WorkspaceStatus {
  terminals: TerminalStatus[];
}

export interface DeviceSessions {
  sessions: NonNullable<SessionRoster["sessions"]>;
  ended?: EndedSession[];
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
    const valid = roster?.sessions !== undefined && !roster.stale;

    result[id] = {
      sessions: roster?.sessions ?? [],
      ended: roster?.ended,
      loaded: roster?.sessions !== undefined,
      valid,
      usableAsCurrent: valid && status === "online" && connection.status === "connected",
    };
  }

  return result;
}

export function workspaceStatuses(
  devices: Device[],
  lists: Record<string, DeviceSessions>,
): Map<string, WorkspaceStatus> {
  const result = new Map<string, WorkspaceStatus>();

  for (const device of devices) {
    const list = lists[device.id];

    if (!list) {
      continue;
    }

    for (const workspace of device.snapshot?.workspaces ?? []) {
      const terminals: TerminalStatus[] = [];

      const location = {
        deviceId: device.id,
        deviceName: device.name,
        workspaceId: workspace.id,
        workspaceName: workspace.name,
      };

      for (const session of list.sessions) {
        if (session.workspaceId !== workspace.id) {
          continue;
        }

        const target = { ...location, sessionId: session.id };
        const cleanupPending = session.state === "ended";

        terminals.push({
          ...target,
          name: session.name,
          summary: session.programStatus,
          current: list.usableAsCurrent && (cleanupPending || session.webStatus === "available"),
          cleanupPending: cleanupPending || undefined,
          status: session.status,
          viewed: session.viewed,
          pendingNotice: session.pendingNotice,
          reminder: session.reminder,
        });
      }

      for (const ended of list.ended ?? []) {
        if (ended.workspaceId !== workspace.id) {
          continue;
        }

        const target = { ...location, sessionId: ended.id };

        terminals.push({
          ...target,
          name: ended.name,
          current: list.usableAsCurrent,
          pendingNotice: ended.pendingNotice,
          ended,
        });
      }

      result.set(`${device.id}/${workspace.id}`, { terminals });
    }
  }

  return result;
}

export const badgeBuckets = ["blocked", "error", "done", "notice"] as const;
export type BadgeBucket = (typeof badgeBuckets)[number];

export function terminalPreview(
  terminal: Pick<SessionInfo, "status" | "pendingNotice" | "reminder">,
): TerminalReport | undefined {
  const { status, pendingNotice, reminder } = terminal;

  if (pendingNotice && (!status || reminder === "notice")) {
    return pendingNotice;
  }

  return status;
}

export function needsAttention(terminal: Pick<SessionInfo, "reminder" | "viewed">): boolean {
  return terminal.viewed === undefined && terminal.reminder !== undefined;
}

export interface TerminalCount {
  count: number;
  unseen: number;
}

export function reminderCount(terminals: readonly TerminalStatus[]): TerminalCount {
  let count = 0;
  let unseen = 0;

  for (const terminal of terminals) {
    if (terminal.reminder) {
      count++;
      if (terminal.current && needsAttention(terminal)) {
        unseen++;
      }
    }
  }

  return { count, unseen };
}

function isRunning(terminal: TerminalStatus): boolean {
  return terminal.status?.state === "working";
}

export interface RunningCount {
  current: number;
  previous: number;
}

// A working terminal can also have a notice in the reminder group.
export function runningCount(terminals: readonly TerminalStatus[]): RunningCount {
  let current: number = 0;
  let previous: number = 0;

  for (const terminal of terminals) {
    if (!isRunning(terminal)) {
      continue;
    }

    if (terminal.current) {
      current++;
    } else {
      previous++;
    }
  }

  return { current, previous };
}

export function failedSession({ explicit, exitCode }: EndedSession): boolean {
  return !explicit && exitCode !== null && exitCode !== 0;
}

type Reminder = TerminalStatus & { reminder: BadgeBucket };

type EndedTerminal = TerminalStatus & { ended: EndedSession };

function isReminder(terminal: TerminalStatus): terminal is Reminder {
  return terminal.reminder !== undefined;
}

function hasEnded(terminal: TerminalStatus): terminal is EndedTerminal {
  return terminal.ended !== undefined;
}

export interface Roster {
  reminders: Reminder[];
  running: TerminalStatus[];
  others: TerminalStatus[];
  ended: EndedTerminal[];
}

export function roster(
  terminals: readonly TerminalStatus[],
  viewing: string | undefined,
  visits: readonly string[],
): Roster {
  const result: Roster = { reminders: [], running: [], others: [], ended: [] };

  for (const terminal of terminals) {
    if (hasEnded(terminal)) {
      result.ended.push(terminal);
    } else if (isReminder(terminal)) {
      result.reminders.push(terminal);
    } else if (isRunning(terminal)) {
      result.running.push(terminal);
    } else {
      result.others.push(terminal);
    }
  }

  const seen = badgeBuckets.length;
  const offlineUnresolved = seen + 1;
  const offlineOther = offlineUnresolved + 1;
  const selected = offlineOther + 1;

  const priority = (terminal: Reminder): number => {
    if (!terminal.current) {
      const unresolved = terminal.reminder === "blocked" || terminal.reminder === "error";

      return unresolved ? offlineUnresolved : offlineOther;
    }

    if (reportKey(terminal) === viewing) {
      return selected;
    }

    if (terminal.viewed) {
      return seen;
    }

    return badgeBuckets.indexOf(terminal.reminder);
  };

  result.reminders.sort((left, right) => {
    const difference = priority(left) - priority(right);

    if (difference) {
      return difference;
    }

    if (!left.current || left.viewed) {
      const visitOrder = visits.indexOf(reportKey(left)) - visits.indexOf(reportKey(right));

      if (visitOrder) {
        return visitOrder;
      }
    }

    const leftReport = terminalPreview(left);
    const rightReport = terminalPreview(right);

    return leftReport && rightReport ? leftReport.receivedAt - rightReport.receivedAt : 0;
  });

  result.ended.sort((left, right) => right.ended.endedAt - left.ended.endedAt);

  return result;
}

// While the list is open its positions belong to the original terminal identities.
export function updateRows(
  rows: readonly TerminalStatus[],
  latest: ReadonlyMap<string, TerminalStatus>,
): TerminalStatus[] {
  return rows.map(
    (row) =>
      latest.get(reportKey(row)) ?? {
        ...row,
        current: false,
        status: undefined,
        pendingNotice: undefined,
        reminder: undefined,
      },
  );
}

// Summary counts describe the terminals outside the fixed rows. A change of
// group updates the controls without moving a terminal that was already expanded.
export function rosterSummary({
  latest,
  fixed,
  expanded,
}: {
  latest: ReadonlyMap<string, TerminalStatus>;
  fixed: readonly TerminalStatus[];
  expanded: readonly TerminalStatus[];
}): Roster & { visible: TerminalStatus[] } {
  const listed = new Set<string>(fixed.map(reportKey));
  const outsideFixedRows = (row: TerminalStatus): boolean => !listed.has(reportKey(row));
  const remaining: TerminalStatus[] = [...latest.values()].filter(outsideFixedRows);
  const visible: TerminalStatus[] = updateRows(expanded.filter(outsideFixedRows), latest);

  return { ...roster(remaining, undefined, []), visible };
}

export function nextReminder(
  rows: readonly TerminalStatus[],
  after?: string,
): TerminalStatus | undefined {
  const index = rows.findIndex((row) => reportKey(row) === after);

  for (let offset = 1; offset <= rows.length; offset++) {
    const row = rows[(index + offset) % rows.length];

    if (row?.current && row.reminder) {
      return row;
    }
  }
}
