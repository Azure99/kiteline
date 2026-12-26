import type { BrowserEvent } from "@kiteline/shared/protocol";
import { useTranslation } from "react-i18next";

export type ReceivedReport = Extract<BrowserEvent, { type: "terminal.notice" }>;
export { reportKey } from "@kiteline/shared/protocol";

export interface ReportActions {
  expand(report: ReceivedReport): void;
  handle(report: ReceivedReport): void;
}

export function noticeTime(time: number): string {
  const date = new Date(time);

  const today = date.toDateString() === new Date().toDateString();
  const clock = date.toTimeString().slice(0, 8);
  const fraction = String(date.getMilliseconds()).padStart(3, "0");

  return today ? `${clock}.${fraction}` : `${date.toLocaleDateString()} ${clock}.${fraction}`;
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

export function ReportSummary({ report }: { report: ReceivedReport }) {
  const { t } = useTranslation();

  const text =
    report.notice.body ||
    report.notice.title ||
    t(($) => (report.notice.state === "blocked" ? $.reports.blocked : $.reports.notification));

  return (
    <span className="max-w-60 truncate text-xs text-muted-foreground" title={text}>
      {text} · {noticeTime(report.receivedAt)}
    </span>
  );
}
