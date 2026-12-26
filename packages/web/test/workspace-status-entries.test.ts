import { expect, test } from "vitest";
import type { ProgramStatusRecord } from "@kiteline/shared/protocol";
import type { ReceivedReport } from "../src/terminal/reports";
import type { TerminalStatus } from "../src/devices/workspace-status";
import { entryState, statusEntries } from "../src/devices/workspace-status-entries";

const terminal: TerminalStatus = {
  deviceId: "device",
  workspaceId: "workspace",
  sessionId: "session",
  name: "Session",
  current: true,
};

function notice(body: string, options: { title?: string; state?: "blocked" } = {}): ReceivedReport {
  return {
    type: "terminal.notice",
    deviceId: "device",
    workspaceId: "workspace",
    sessionId: "session",
    name: "Session",
    noticeId: "notice",
    receivedAt: 1,
    reportedAt: 1,
    notice: { title: "Earlier report", body, ...options },
  };
}

test("an open wait leads with its own text; other records stay newest first", () => {
  const records: ProgramStatusRecord[] = [
    { id: "", state: "blocked", kind: "question", msg: "Overwrite?" },
    { id: "worker", state: "working", msg: "Tests 128/240" },
    { id: "finished", state: "done", msg: "Docs updated" },
  ];

  const view = statusEntries(terminal, records);

  expect(view.lead).toMatchObject({ type: "program", record: { id: "", state: "blocked" } });
  expect(view.preview).toBe("Overwrite?");
  expect(view.more).toBe(2);

  expect(view.entries.map((entry) => entry.type === "program" && entry.record.id)).toEqual([
    "",
    "finished",
    "worker",
  ]);

  const completed = statusEntries(terminal, records.slice(1));

  expect(entryState(completed.lead)).toBe("done");
  expect(completed.preview).toBe("Docs updated");
});

test("permission requests and history keep their own titles even with identical prompts", () => {
  const report = notice("Approve?", { title: "Stop the release" });

  const billing: ProgramStatusRecord = {
    id: "billing",
    state: "blocked",
    kind: "permission",
    title: "Delete test orders",
    app: "Billing",
    msg: "Approve?",
  };

  const review: ProgramStatusRecord = {
    ...billing,
    id: "review",
    title: "Read the audit log",
    app: "Review",
  };

  const release: ProgramStatusRecord = {
    id: "",
    state: "done",
    title: "Proceed with release",
    app: "Release",
    msg: "Approve?",
  };

  const records = [billing, review, release];
  const view = statusEntries({ ...terminal, report }, records);

  expect(view.entries).toEqual([
    { type: "program", record: review, app: "Review" },
    { type: "program", record: billing, app: "Billing" },
    { type: "program", record: release, app: "Release" },
    { type: "report", report },
  ]);

  expect(view.preview).toBe("Approve?");
  expect(view.more).toBe(3);
  expect(statusEntries(terminal, records).entries).toEqual(view.entries.slice(0, -1));
});

test("a missing or empty message never hides a program title or notification", () => {
  const report = notice("");

  const view = statusEntries({ ...terminal, report }, [
    { id: "first", state: "done", title: "First" },
    { id: "working", state: "working" },
    { id: "last", state: "done", title: "Last", msg: "" },
  ]);

  expect(view.entries).toMatchObject([
    { type: "program", record: { title: "Last" } },
    { type: "program", record: { id: "working" } },
    { type: "program", record: { title: "First" } },
    { type: "report", report },
  ]);

  expect(view.preview).toBeUndefined();
  expect(view.more).toBe(3);
});

test("display text removes direction controls without changing source records", () => {
  const report = notice("Approve?", { state: "blocked" });

  const record: ProgramStatusRecord = {
    id: "worker",
    state: "blocked",
    kind: "permission",
    app: "WorkerApp",
    title: "\uFEFF\u200B\u061cRequest\u202e",
    msg: "Approve\u202e?",
  };

  const original = { ...record };
  const view = statusEntries({ ...terminal, report }, [record]);

  expect(view.entries).toEqual([
    {
      type: "program",
      record: { ...record, title: "\uFEFF\u200BRequest", msg: "Approve?" },
      app: "WorkerApp",
    },
    { type: "report", report },
  ]);

  expect(view.preview).toBe("Approve?");
  expect(view.more).toBe(1);
  expect(record).toEqual(original);
});

test("an empty program status never borrows the notification body", () => {
  const report = notice("Old reply");
  const view = statusEntries({ ...terminal, report }, [{ id: "", state: "done" }]);

  expect(entryState(view.lead)).toBe("done");
  expect(view.preview).toBeUndefined();
  expect(view.more).toBe(1);
  expect(view.entries[1]).toEqual({ type: "report", report });
  for (const state of ["working", "blocked", "error"] as const) {
    expect(statusEntries({ ...terminal, report }, [{ id: "", state }]).preview).toBeUndefined();
  }

  expect(
    statusEntries({ ...terminal, report: notice("Old question", { state: "blocked" }) }, [
      { id: "", state: "done" },
    ]).preview,
  ).toBeUndefined();

  expect(
    statusEntries({ ...terminal, report }, [{ id: "", state: "done", msg: "Current result" }])
      .preview,
  ).toBe("Current result");
});

test("without records all known states remain in one summary section and history stays separate", () => {
  const report = notice("Cleared child's question", { state: "blocked" });

  const source: TerminalStatus = {
    ...terminal,
    current: false,
    summary: { states: ["working", "done", "blocked", "idle"], records: 100 },
    report,
  };

  const view = statusEntries(source, undefined);

  expect(view.lead).toEqual({ type: "summary", states: ["blocked", "working", "done"] });
  expect(entryState(view.lead)).toBe("blocked");
  expect(view.preview).toBeUndefined();
  expect(view.more).toBe(1);
  expect(view.entries[1]).toEqual({ type: "report", report });
  expect(statusEntries({ ...source, report: undefined }, undefined).more).toBe(0);

  expect(
    statusEntries(
      { ...source, summary: { states: ["done"], records: 1 }, report: notice("Old reply") },
      undefined,
    ).preview,
  ).toBeUndefined();
});

test("idle-only stays explicit, while idle with a notification leads with that notification", () => {
  const records: ProgramStatusRecord[] = [{ id: "", state: "idle", app: "codex" }];
  const idle = statusEntries(terminal, records);

  expect(idle.lead).toEqual({ type: "summary", states: ["idle"] });
  expect(idle.more).toBe(0);
  const report = notice("Final reply excerpt");
  const notified = statusEntries({ ...terminal, report }, records);

  expect(notified.lead).toEqual({ type: "report", report });
  expect(notified.preview).toBeUndefined();
  expect(notified.more).toBe(0);

  expect(
    statusEntries({ ...terminal, summary: { states: ["idle"], records: 1 } }, []).entries,
  ).toEqual([]);
});

test("idle ancestors supply app names without adding sections", () => {
  const view = statusEntries(terminal, [
    { id: "", state: "idle", app: "Root" },
    { id: "group", state: "idle", app: "WorkerApp" },
    { id: "group/one", state: "working", msg: "First" },
    { id: "group/two", state: "working", msg: "Second" },
  ]);

  expect(view.entries).toMatchObject([
    { type: "program", record: { id: "group/two" }, app: "WorkerApp" },
    { type: "program", record: { id: "group/one" }, app: "WorkerApp" },
  ]);

  expect(view.more).toBe(1);
});
