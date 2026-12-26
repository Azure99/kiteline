import {
  programStatusApp,
  stripBidiControls,
  type ProgramStatusRecord,
} from "@kiteline/shared/protocol";
import type { ReceivedReport } from "../terminal/reports";
import { isOpen, leadState, type TerminalStatus } from "./workspace-status";

type State = ProgramStatusRecord["state"];

export type StatusEntry =
  | { type: "program"; record: ProgramStatusRecord; app?: string }
  | { type: "summary"; states: State[] }
  | { type: "report"; report: ReceivedReport };

/**
 * Put open waits and errors first, then the root, then other children, newest first.
 * Different requests can have identical prompts. Keep each program record and history separate.
 * The list and its +x count use these same entries.
 */
export function statusEntries(
  terminal: TerminalStatus,
  records: ProgramStatusRecord[] | undefined,
): {
  entries: StatusEntry[];
  lead: StatusEntry | undefined;
  preview: string | undefined;
  more: number;
} {
  const entries: StatusEntry[] = [];

  if (records) {
    const displayRecords = records.map((record) => {
      const display = { ...record };

      if (display.title !== undefined) {
        display.title = stripBidiControls(display.title);
      }

      if (display.msg !== undefined) {
        display.msg = stripBidiControls(display.msg);
      }

      return display;
    });

    const ordered = displayRecords.reverse().filter((record) => record.state !== "idle");

    function priority(record: ProgramStatusRecord): number {
      if (isOpen(record.state)) {
        return 0;
      }

      return record.id === "" ? 1 : 2;
    }

    ordered.sort((first, second) => priority(first) - priority(second));

    for (const record of ordered) {
      entries.push({ type: "program", record, app: programStatusApp(record, displayRecords) });
    }
  } else {
    const states = (terminal.summary?.states ?? []).filter((state) => state !== "idle");
    const state = leadState(terminal.summary);

    if (state) {
      entries.push({ type: "summary", states: [state, ...states.filter((s) => s !== state)] });
    }
  }

  const report = terminal.report;

  if (report) {
    entries.push({ type: "report", report });
  }

  const idle = records
    ? records.some((record) => record.state === "idle")
    : terminal.summary?.states.includes("idle");

  if (!entries.length && idle) {
    entries.push({ type: "summary", states: ["idle"] });
  }

  const lead = entries[0];

  const preview = lead?.type === "program" ? lead.record.msg || undefined : undefined;

  return { entries, lead, preview, more: Math.max(0, entries.length - 1) };
}

/** The state a section shows; "notice" for a notification on its own. */
export function entryState(entry: StatusEntry | undefined) {
  if (entry?.type === "program") {
    return entry.record.state;
  }

  return entry?.type === "summary" ? (entry.states[0] ?? "idle") : "notice";
}
