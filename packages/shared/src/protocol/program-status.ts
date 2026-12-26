import type { ProgramReport, TerminalReport } from "./index.js";
import {
  terminalNoticeTitleBytes,
  terminalNoticeBodyBytes,
  stripBidiControls,
} from "./terminal-notice.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export const programStatusRecordLimit = 256;
export const programStates = ["idle", "working", "done", "blocked", "error"] as const;

export type ProgramState = (typeof programStates)[number];
export type ProgramStatusKind = "permission" | "question" | "auth";
export interface ProgramStatusRecord {
  id: string;
  reportId?: string;
  receivedAt?: number;
  state: ProgramState;
  kind?: ProgramStatusKind;
  progress?: number;
  app?: string;
  title?: string;
  msg?: string;
}
export type ProgramStatusReport = ProgramStatusRecord | { id: string; state: "clear" };
export interface ProgramStatusSummary {
  states: ProgramState[];
  records: number;
  rootState?: ProgramState;
}

function decodeText(value: string, decodedLimit: number): string | undefined {
  const encodedLimit = Math.ceil(decodedLimit / 3) * 4;

  if (
    value.length > encodedLimit ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}(?:==)?|[A-Za-z0-9+/]{3}=?|)?$/.test(value)
  ) {
    return;
  }

  try {
    const bytes = Uint8Array.from(atob(value), (character) => character.charCodeAt(0));

    if (bytes.length > decodedLimit) {
      return;
    }

    const text = decoder.decode(bytes);

    for (const character of text) {
      const code = character.charCodeAt(0);

      if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
        return;
      }
    }

    return text;
  } catch {
    return;
  }
}

/** Program Status Protocol rev 0.4. Invalid reports never partially change records. */
export function parseProgramStatus(body: string): ProgramStatusReport | undefined {
  // Include the longer ST terminator in the receive limit.
  if (encoder.encode(body).length + 9 > 4096) {
    return;
  }

  const fields = new Map<string, string>();

  for (const pair of body.split(":")) {
    const separator = pair.indexOf("=");

    if (separator < 0) {
      continue;
    }

    const key = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();

    if (encoder.encode(key).length > 16) {
      return;
    }

    if (
      key === "id" &&
      (!/^[A-Za-z0-9_.+-]{1,32}(?:\/[A-Za-z0-9_.+-]{1,32})*$/.test(value) ||
        value.length > 128 ||
        value.split("/").length > 8)
    ) {
      return;
    }

    if (!/^[a-z]+$/.test(key) || !/^[A-Za-z0-9_.,+/=-]*$/.test(value)) {
      continue;
    }

    if (key === "app" && value.length > 32) {
      return;
    }

    if (key === "msg" || key === "title") {
      const maximumBytes = key === "msg" ? terminalNoticeBodyBytes : terminalNoticeTitleBytes;
      const text = decodeText(value, maximumBytes);

      if (text === undefined) {
        return;
      }

      fields.set(key, text);
    } else {
      fields.set(key, value);
    }
  }

  const state = fields.get("state");
  const id = fields.get("id") ?? "";

  if (state === "clear") {
    return { id, state };
  }

  if (!programStates.includes(state as ProgramState)) {
    return;
  }

  const report: ProgramStatusRecord = { id, state: state as ProgramState };
  const app = fields.get("app");

  if (app && /^[A-Za-z0-9_.+-]{1,32}$/.test(app)) {
    report.app = app;
  }

  for (const key of ["title", "msg"] as const) {
    const text = fields.get(key);

    if (text !== undefined) {
      report[key] = text;
    }
  }

  const kind = fields.get("kind");

  if (state === "blocked" && (kind === "permission" || kind === "question" || kind === "auth")) {
    report.kind = kind;
  }

  const progress = fields.get("progress");

  if (
    (state === "working" || state === "blocked") &&
    progress !== undefined &&
    /^\d+$/.test(progress) &&
    Number(progress) <= 100
  ) {
    report.progress = Number(progress);
  }

  return report;
}

export function programStatusApp(record: ProgramStatusRecord, records: ProgramStatusRecord[]) {
  let id = record.id;

  for (;;) {
    const app = records.find((candidate) => candidate.id === id)?.app;

    if (app) {
      return app;
    }

    if (!id) {
      return;
    }

    const slash = id.lastIndexOf("/");

    id = slash < 0 ? "" : id.slice(0, slash);
  }
}

export type ReportIdentity = Pick<TerminalReport, "reportId" | "receivedAt">;

export function newReportIdentity(): ReportIdentity {
  return { reportId: crypto.randomUUID(), receivedAt: Date.now() };
}

type ProgramAppearance = ProgramStatusRecord & ReportIdentity;

export class ProgramStatusStore {
  private records = new Map<string, { record: ProgramAppearance; appearanceSeq: number }>();

  snapshot() {
    return [...this.records.values()].map(({ record }) => ({ ...record }));
  }

  find(matches: (record: ProgramStatusRecord) => boolean) {
    for (const { record, appearanceSeq } of this.records.values()) {
      if (matches(record)) {
        return { ...record, appearanceSeq };
      }
    }
  }

  summary(): ProgramStatusSummary {
    return summarizeProgramStatus([...this.records.values()].map(({ record }) => record));
  }

  currentReport(): ProgramReport | undefined {
    const records = [...this.records.values()].map(({ record }) => record);

    const lead =
      records.findLast((record) => record.state === "blocked") ??
      records.findLast(({ id, state }) => state === "error" || (id === "" && state !== "idle")) ??
      records.findLast((record) => record.state === "working") ??
      records.findLast((record) => record.state === "done");

    if (!lead || lead.state === "idle") {
      return;
    }

    return {
      reportId: lead.reportId,
      receivedAt: lead.receivedAt,
      state: lead.state,
      title: stripBidiControls(lead.title ?? ""),
      body: stripBidiControls(lead.msg ?? ""),
      programId: lead.id,
      app: programStatusApp(lead, records),
      kind: lead.kind,
    };
  }

  apply(report: ProgramStatusReport, appearanceSeq: number): ProgramAppearance | undefined {
    if (report.state === "clear") {
      if (!report.id) {
        this.records.clear();
      } else {
        for (const id of this.records.keys()) {
          if (id === report.id || id.startsWith(`${report.id}/`)) {
            this.records.delete(id);
          }
        }
      }

      return;
    }

    // New records, state changes and changed kind/title/msg on blocked/done/error move to the
    // end. Repeats, working progress and idle text keep their place.
    const previous = this.records.get(report.id);

    const appeared =
      !previous ||
      previous.record.state !== report.state ||
      ((report.state === "blocked" || report.state === "done" || report.state === "error") &&
        (previous.record.kind !== report.kind ||
          previous.record.title !== report.title ||
          previous.record.msg !== report.msg));

    if (appeared) {
      const record: ProgramAppearance = { ...report, ...newReportIdentity() };

      if (!report.id && report.state === "working") {
        this.clearCompletedChildren();
      }

      this.records.delete(report.id);
      if (this.records.size >= programStatusRecordLimit) {
        // Evicting a running root would make child completions look like overall completion.
        for (const id of this.records.keys()) {
          if (id) {
            this.records.delete(id);
            break;
          }
        }
      }

      this.records.set(report.id, { record, appearanceSeq });

      return record;
    }

    const { reportId, receivedAt } = previous.record;

    previous.record = { ...report, reportId, receivedAt };
  }

  private clearCompletedChildren(): void {
    for (const [id, { record }] of this.records) {
      if (id && record.state === "done") {
        this.records.delete(id);
      }
    }
  }

  finish(reason: "prompt" | "exit"): void {
    if (reason === "prompt") {
      this.clearCompletedChildren();
    }

    for (const [id, { record }] of this.records) {
      if (record.state === "working" || record.state === "blocked") {
        this.records.delete(id);
      }
    }
  }

  reset() {
    this.records.clear();
  }
}

/** States newest appearance first, so a change in which state leads changes the summary. */
export function summarizeProgramStatus(records: ProgramStatusRecord[]): ProgramStatusSummary {
  const appeared: ProgramState[] = [];

  for (const record of [...records].reverse()) {
    if (!appeared.includes(record.state)) {
      appeared.push(record.state);
    }
  }

  return {
    states: appeared,
    records: records.length,
    rootState: records.find((record) => record.id === "")?.state,
  };
}
