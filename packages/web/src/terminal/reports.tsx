import type { BrowserEvent, TerminalReport } from "@kiteline/shared/protocol";
import type { ReactElement } from "react";
import type { TerminalTarget } from "./display";
import { useTranslation } from "react-i18next";

export type ReceivedReport = Extract<BrowserEvent, { type: "terminal.notice" }>;
export { reportKey } from "@kiteline/shared/protocol";

export type RecordTerminalView = (
  target: TerminalTarget,
  reportIds: string[],
  viewed: "seen" | "visited",
) => void;

export interface ReportTarget extends TerminalTarget {
  noticeId: string;
}

export interface ReportActions {
  expand(report: ReportTarget): void;
  handle(report: ReportTarget): void;
}

export function noticeTime(time: number): string {
  const date = new Date(time);

  const today = date.toDateString() === new Date().toDateString();
  const clock = date.toTimeString().slice(0, 5);
  const day = date.toLocaleDateString(undefined, { month: "short", day: "numeric" });

  return today ? clock : `${day} ${clock}`;
}

export function ReportMark() {
  const { t } = useTranslation();

  // A plain element keeps its size inside buttons and menu items, which resize every svg.
  return (
    <span
      role="img"
      aria-label={t(($) => $.reports.pending)}
      className="size-2 shrink-0 rounded-full bg-primary"
    />
  );
}

export function ReportSummary({ report }: { report: TerminalReport }): ReactElement {
  const { t } = useTranslation();

  const text = report.body || report.title || t(($) => $.status[`level_${report.state}`]);

  return (
    <span className="max-w-60 truncate text-xs text-muted-foreground" title={text}>
      {text} · {noticeTime(report.receivedAt)}
    </span>
  );
}
