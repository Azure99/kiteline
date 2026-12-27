import { expect, test } from "vitest";
import type { ProgramStatusRecord, ProgramReport, TerminalReport } from "@kiteline/shared/protocol";
import type { TerminalStatus } from "../src/devices/workspace-status";
import { statusEntries } from "../src/devices/workspace-status-entries";

const terminal: TerminalStatus = {
  deviceId: "laptop",
  workspaceId: "shop",
  deviceName: "Laptop",
  workspaceName: "Shop",
  sessionId: "deploy",
  name: "Deploy",
  current: true,
};

const receivedAt = Date.parse("2026-12-24T09:15:00Z");

const status: ProgramReport = {
  reportId: "child-wait",
  state: "blocked",
  programId: "billing",
  app: "Invoice",
  title: "Delete test orders",
  body: "Approve?",
  receivedAt,
};

const notice: TerminalReport = {
  state: "notice",
  title: "Report",
  body: "Read the invoice",
  receivedAt,
  reportId: "invoice",
};

test("the selected question leads, followed by other programs and the ordinary notice", () => {
  const records: ProgramStatusRecord[] = [
    { id: "billing", state: "blocked", reportId: status.reportId, msg: "Approve?" },
    { id: "", state: "blocked", reportId: "root-wait", msg: "Approve?", title: "Publish release" },
    { id: "tests", state: "working", reportId: "progress", progress: 20 },
  ];

  const entries = statusEntries({ ...terminal, status, pendingNotice: notice }, records);

  expect(entries).toMatchObject([
    status,
    { programId: "tests", state: "working", progress: 20 },
    { programId: "", title: "Publish release", body: "Approve?" },
    notice,
  ]);
});

test("display strips direction controls without changing the original title or text", () => {
  const untrusted = { ...status, title: "\u061cRequest\u202e", body: "Approve\u202e?" };

  expect(statusEntries({ ...terminal, status: untrusted })).toMatchObject([
    { title: "Request", body: "Approve?" },
  ]);

  expect(untrusted.body).toBe("Approve\u202e?");
});

test("a retained exit still shows the last notice after a server restart", () => {
  const ended = {
    id: terminal.sessionId,
    workspaceId: terminal.workspaceId,
    name: terminal.name,
    endedAt: receivedAt,
    explicit: true,
    exitCode: null,
    lastNotice: notice,
    status,
  };

  expect(statusEntries({ ...terminal, ended })).toMatchObject([status, notice]);

  expect(statusEntries({ ...terminal, ended, pendingNotice: notice })).toMatchObject([
    status,
    notice,
  ]);
});

test("a later snapshot cannot replace the message or progress of the expanded report", () => {
  const later: ProgramStatusRecord = {
    id: "billing",
    reportId: "billing-deploy",
    state: "working",
    msg: "Processing orders",
    progress: 40,
    receivedAt: Date.parse("2026-12-24T09:18:00Z"),
  };

  const entries = statusEntries({ ...terminal, status }, [later]);

  expect(entries).toMatchObject([status]);
  expect(entries[0]?.progress).toBeUndefined();
});
