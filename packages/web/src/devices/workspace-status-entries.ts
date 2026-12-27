import {
  programStatusApp,
  stripBidiControls,
  type ProgramStatusRecord,
  type TerminalReport,
} from "@kiteline/shared/protocol";
import { apiError, rpc } from "../lib/api";
import type { ReadOptions } from "../lib/read-controller";
import type { TerminalStatus } from "./workspace-status";

export interface RecordsReading {
  records?: ProgramStatusRecord[];
  error?: unknown;
}

export function programRecords(
  { deviceId, workspaceId, sessionId, current }: TerminalStatus,
  receive: (reading: RecordsReading) => void,
): ReadOptions<RecordsReading> {
  return {
    enabled: current,
    dependencies: [deviceId, workspaceId, sessionId],
    foreground: "keep",
    read: async ({ signal }) => {
      const snapshot = await rpc(deviceId, "sessions.snapshot", { workspaceId, sessionId }, signal);

      if (snapshot.reason === "ended") {
        return {
          records: snapshot.snapshot?.programStatus,
          error: snapshot.snapshotError && apiError(snapshot.snapshotError),
        };
      }

      return { records: snapshot.programStatus };
    },
    receive,
  };
}

export interface StatusEntry {
  reportId?: string;
  programId?: string;
  state: TerminalReport["state"];
  title: string;
  body: string;
  app?: string;
  progress?: number;
  receivedAt?: number;
}

export function statusEntries(
  terminal: TerminalStatus,
  records: ProgramStatusRecord[] = [],
): StatusEntry[] {
  const entries: StatusEntry[] = [];
  const lead = terminal.status ?? terminal.ended?.status;

  if (lead) {
    const record = records.find((item) => item.reportId === lead.reportId);

    entries.push({ ...lead, progress: record?.progress });
  }

  for (const record of [...records].reverse()) {
    // A snapshot can arrive after the same program has already asked a new question.
    // Keep the selected report intact and add only the other programs.
    if (record.state === "idle" || record.id === lead?.programId) {
      continue;
    }

    entries.push({
      reportId: record.reportId,
      programId: record.id,
      state: record.state,
      app: programStatusApp(record, records),
      title: record.title ?? "",
      body: record.msg ?? "",
      progress: record.progress,
      receivedAt: record.receivedAt,
    });
  }

  const notice = terminal.pendingNotice ?? terminal.ended?.lastNotice;

  if (notice) {
    entries.push(notice);
  }

  return entries.map((entry) => ({
    ...entry,
    title: stripBidiControls(entry.title),
    body: stripBidiControls(entry.body),
  }));
}
