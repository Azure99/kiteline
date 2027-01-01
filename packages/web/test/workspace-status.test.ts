import { expect, test } from "vitest";
import { reportKey, type TerminalReport } from "@kiteline/shared/protocol";
import {
  failedSession,
  nextReminder,
  reminderCount,
  roster,
  rosterSummary,
  runningCount,
  terminalPreview,
  updateRows,
  type Roster,
  type TerminalStatus,
} from "../src/devices/workspace-status";

function terminal(name: string, state: TerminalReport["state"], time: string): TerminalStatus {
  const row: TerminalStatus = {
    name,
    deviceId: "laptop",
    deviceName: "Laptop",
    workspaceId: "shop",
    workspaceName: "Shop",
    sessionId: name,
    current: true,
    reminder: state === "working" ? undefined : state,
  };

  const report = { reportId: name, title: "", body: name, receivedAt: Date.parse(time) };

  if (state === "notice") {
    row.pendingNotice = { ...report, state };
  } else {
    row.status = { ...report, state, programId: "" };
  }

  return row;
}

const first = terminal("Checkout", "blocked", "2026-12-24T08:04Z");
const second = terminal("Login", "blocked", "2026-12-24T08:05Z");
const error = terminal("Build", "error", "2026-12-24T08:00Z");
const done = terminal("Docs", "done", "2026-12-24T08:01Z");
const notice = terminal("Tests", "notice", "2026-12-24T08:00Z");
const running = terminal("Deploy", "working", "2026-12-24T08:02Z");

test("the visible priority order is the exact cycle for a repeated jump", () => {
  const {
    reminders,
    running: runningRows,
    others,
  }: Roster = roster([notice, error, second, done, first, running], undefined, []);

  expect(reminders).toEqual([first, second, error, done, notice]);
  expect(runningRows).toEqual([running]);
  expect(others).toEqual([]);

  let after: string | undefined;

  for (const row of [...reminders, first]) {
    expect(nextReminder(reminders, after)).toBe(row);
    after = reportKey(row);
  }
});

test("looking changes counts while only a deliberate visit moves done and notice into others", () => {
  const entries: TerminalStatus[] = [
    { ...first, viewed: "visited" },
    { ...error, viewed: "seen" },
    { ...notice, viewed: "seen" },
    { ...done, viewed: "visited", reminder: undefined },
    second,
  ];

  const visits = [reportKey(error), reportKey(first)];
  const { reminders, others } = roster(entries, reportKey(notice), visits);

  expect(reminders.map((row) => row.name)).toEqual(["Login", "Build", "Checkout", "Tests"]);
  expect(others.map((row) => row.name)).toEqual(["Docs"]);
  expect(reminderCount(entries)).toEqual({ unseen: 1, count: 4 });
  expect(reminderCount(entries.filter((row) => row.viewed))).toEqual({ unseen: 0, count: 3 });
});

test("an open list keeps the same targets when a prompt is answered, disappears or arrives elsewhere", () => {
  const { reminders } = roster([first, error, second], undefined, []);
  const updated = { ...first, status: running.status, reminder: undefined };
  const entries = [notice, updated, second];
  const rows = updateRows(reminders, new Map(entries.map((row) => [reportKey(row), row])));

  expect(rows.map(reportKey)).toEqual(reminders.map(reportKey));
  expect(rows[0]).toBe(updated);
  expect(nextReminder(rows)).toBe(second);
  expect(nextReminder(rows, reportKey(second))).toBe(second);
});

test("an offline wait stays hollow but cannot be jumped to", () => {
  const previous = { ...first, current: false };
  const { reminders } = roster([previous], undefined, []);

  expect(reminders).toEqual([previous]);
  expect(reminderCount(reminders)).toEqual({ count: 1, unseen: 0 });
  expect(nextReminder(reminders)).toBeUndefined();
});

test("only a known unsuccessful exit counts as a failure", () => {
  const ended = {
    id: "build",
    workspaceId: "shop",
    name: "Build",
    explicit: false,
    endedAt: Date.now(),
  };

  expect(failedSession({ ...ended, exitCode: null })).toBe(false);
  expect(failedSession({ ...ended, exitCode: 0 })).toBe(false);
  expect(failedSession({ ...ended, exitCode: 1 })).toBe(true);
  expect(failedSession({ ...ended, exitCode: 1, explicit: true })).toBe(false);
});

test("when the only running terminal exits, the summary changes groups without moving its open row", () => {
  const finished: TerminalStatus = {
    ...running,
    status: undefined,
    ended: {
      id: running.sessionId,
      workspaceId: running.workspaceId,
      name: running.name,
      explicit: false,
      exitCode: 0,
      endedAt: Date.parse("2026-12-24T08:06Z"),
    },
  };

  const latest = new Map([[reportKey(finished), finished]]);

  const closed: ReturnType<typeof rosterSummary> = rosterSummary({
    latest,
    fixed: [],
    expanded: [],
  });

  expect(closed.running).toEqual([]);
  expect(closed.others).toEqual([]);
  expect(closed.ended).toEqual([finished]);
  expect(closed.visible).toEqual([]);

  const expanded: ReturnType<typeof rosterSummary> = rosterSummary({
    latest,
    fixed: [],
    expanded: [running],
  });

  expect(expanded.visible).toEqual([finished]);
  expect(expanded.ended).toEqual([finished]);
});

test("an already visible reminder is not counted again in a summary after it starts running", () => {
  const resumed = { ...first, status: running.status, reminder: undefined };
  const latest = new Map([[reportKey(resumed), resumed]]);

  const summary: ReturnType<typeof rosterSummary> = rosterSummary({
    latest,
    fixed: [first],
    expanded: [],
  });

  expect(summary.running).toEqual([]);
  expect(summary.others).toEqual([]);
  expect(summary.visible).toEqual([]);
});

test("a running program keeps its state while its unvisited notice supplies the preview and mark", () => {
  const deployment: TerminalStatus = {
    ...running,
    pendingNotice: notice.pendingNotice,
    reminder: "notice",
  };

  const seen: TerminalStatus = { ...deployment, viewed: "seen" };
  const visited: TerminalStatus = { ...deployment, viewed: "visited", reminder: undefined };

  expect(terminalPreview(deployment)).toEqual(notice.pendingNotice);
  expect(terminalPreview(seen)).toEqual(notice.pendingNotice);
  expect(reminderCount([seen])).toEqual({ count: 1, unseen: 0 });
  expect(roster([visited], undefined, []).running).toEqual([visited]);
  expect(terminalPreview(visited)).toEqual(running.status);
});

test("offline waits and errors precede older completions even when a completion is being viewed", () => {
  const offline = [done, notice, first, error].map((row) => ({ ...row, current: false }));
  const visits = [notice, done, error, first].map(reportKey);
  const { reminders } = roster(offline, reportKey(done), visits);

  expect(reminders.map((row) => row.reminder)).toEqual(["error", "blocked", "notice", "done"]);
  expect(nextReminder(reminders)).toBeUndefined();
});

test("a working terminal with a notice counts toward the dot but appears only once", (): void => {
  const compiling: TerminalStatus = { ...notice, status: running.status };
  const previous: TerminalStatus = { ...running, current: false };
  const entries: TerminalStatus[] = [previous, done, compiling];

  expect(runningCount(entries)).toEqual({ current: 1, previous: 1 });
  expect(reminderCount(entries)).toEqual({ count: 2, unseen: 2 });

  expect(roster(entries, undefined, [])).toEqual({
    reminders: [done, compiling],
    running: [previous],
    others: [],
    ended: [],
  });
});

test("a newly blocked program stays on its open running row without a duplicate reminder", (): void => {
  const blocked: TerminalStatus = { ...running, status: first.status, reminder: "blocked" };
  const latest = new Map<string, TerminalStatus>([[reportKey(blocked), blocked]]);
  const fixed: TerminalStatus[] = updateRows([running], latest);

  expect(fixed).toEqual([blocked]);
  expect(rosterSummary({ latest, fixed, expanded: [] }).reminders).toEqual([]);
});
