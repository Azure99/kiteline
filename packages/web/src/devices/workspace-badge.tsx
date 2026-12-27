import { Popover } from "@base-ui/react/popover";
import type { TFunction } from "i18next";
import { Bell, ChevronDown, ChevronRight, X } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { reportKey, stripBidiControls, type TerminalActivity } from "@kiteline/shared/protocol";
import { ErrorNotice } from "../components/error-notice";
import { Button } from "../components/ui/button";
import { rpc } from "../lib/api";
import { useCanHover } from "../lib/use-can-hover";
import { useMobile } from "../lib/use-mobile";
import { useRead } from "../lib/use-read";
import { noticeTime, type ReportActions } from "../terminal/reports";
import {
  badgeBuckets,
  failedSession,
  needsAttention,
  nextReminder,
  reminderCount,
  terminalPreview,
  roster,
  rosterSummary,
  updateRows,
  type BadgeBucket,
  type TerminalStatus,
} from "./workspace-status";
import { programRecords, statusEntries, type RecordsReading } from "./workspace-status-entries";

const hoverDelay = 150;
const leaveDelay = 200;
const popupMargin = 8;
const minimumListHeight = 260;

export interface RosterNavigation {
  viewing?: string;
  visits: readonly string[];
  reports: ReportActions;
  open(terminal: TerminalStatus): void;
}

interface OpenRoster {
  reminders: TerminalStatus[];
  after?: string;
  keyboard?: boolean;
  sheet: boolean;
  top?: number;
}

export function TerminalRoster({
  workspace,
  terminals,
  navigation,
  unknownDevices = [],
}: {
  workspace?: string;
  terminals: readonly TerminalStatus[];
  navigation: RosterNavigation;
  unknownDevices?: { id: string; name: string }[];
}): ReactElement | null {
  const { t } = useTranslation();
  const canHover = useCanHover();
  const mobile = useMobile();
  const [open, setOpen] = useState<OpenRoster>();
  const trigger = useRef<HTMLButtonElement>(null);
  const [popup, setPopup] = useState<HTMLDivElement | null>(null);
  const touch = useRef(false);
  const bell = workspace === undefined;
  const title = workspace ?? t(($) => $.status.all);
  const count = reminderCount(terminals);

  const counts = badgeBuckets
    .map((bucket) => ({
      bucket,
      ...reminderCount(terminals.filter((row) => row.reminder === bucket)),
    }))
    .filter((item) => item.count);

  const mostUrgent: BadgeBucket | undefined =
    counts.find((item) => item.unseen > 0)?.bucket ?? counts.at(0)?.bucket;

  const latest = new Map(terminals.map((row) => [reportKey(row), row]));
  const rows = open && updateRows(open.reminders, latest);

  useLayoutEffect(() => {
    if (open?.keyboard) {
      const list = popup;

      const destination = list?.querySelector<HTMLElement>(
        ".status-row-main:not(:disabled), button:not(:disabled)",
      );

      (destination ?? list)?.focus();
    }
  }, [open?.keyboard, popup]);

  useEffect(() => {
    if (!open) {
      return;
    }

    function closeRoster(): void {
      setOpen(undefined);
    }

    function dismiss(event: KeyboardEvent): void {
      const inside: boolean =
        popup?.contains(document.activeElement) || trigger.current === document.activeElement;

      if (event.key === "Escape") {
        // The focused terminal may interpret Escape as an answer to a pending question.
        event.preventDefault();
        event.stopPropagation();
        closeRoster();

        if (inside) {
          trigger.current?.focus();
        }
      } else if (!inside) {
        closeRoster();
      }
    }

    document.addEventListener("keydown", dismiss, true);

    if (open.sheet) {
      window.addEventListener("popstate", closeRoster);
    }

    return () => {
      document.removeEventListener("keydown", dismiss, true);
      window.removeEventListener("popstate", closeRoster);
    };
  }, [open, popup]);

  if (!bell && !count.count && !open) {
    return null;
  }

  const labels = [bell ? t(($) => $.status.nextReminder) : title];

  if (bell && count.count > 0) {
    labels.push(t(($) => $.status.reminders, { count: count.unseen || count.count }));
  } else if (!bell) {
    for (const { bucket, count, unseen } of counts) {
      labels.push(t(($) => $.status[`count_${bucket}`], { count: unseen || count }));
    }
  }

  function freezeRows(): OpenRoster {
    const { reminders } = roster(terminals, navigation.viewing, navigation.visits);
    const sheet = mobile && (!canHover || touch.current);

    if (!bell && !mobile && trigger.current) {
      const upperLimit = window.innerHeight - minimumListHeight - popupMargin;

      const top = Math.max(
        popupMargin,
        Math.min(trigger.current.getBoundingClientRect().top, upperLimit),
      );

      return { reminders, sheet, top };
    }

    return { reminders, sheet };
  }

  function enter(terminal: TerminalStatus): void {
    navigation.open(terminal);
    setOpen(undefined);
  }

  function jump(): void {
    const frozen = open ?? freezeRows();
    const next = nextReminder(rows ?? frozen.reminders, frozen.after);

    if (!next) {
      setOpen(frozen);

      return;
    }

    if (bell && canHover) {
      setOpen({ ...frozen, keyboard: false, after: reportKey(next) });
      navigation.open(next);
    } else {
      enter(next);
    }
  }

  return (
    <Popover.Root
      open={!!open}
      modal={open?.sheet}
      onOpenChange={(next, details) => {
        if (details.reason === "trigger-press") {
          details.cancel();

          return;
        }

        if (!next && details.reason === "focus-out" && open?.after) {
          details.cancel();

          return;
        }

        setOpen(next ? (open ?? freezeRows()) : undefined);
      }}
    >
      <Popover.Trigger
        ref={trigger}
        openOnHover={canHover}
        delay={hoverDelay}
        closeDelay={leaveDelay}
        aria-label={labels.join(" · ")}
        className={bell ? "reminder-bell" : "workspace-badge"}
        onPointerDown={(event) => {
          touch.current = event.pointerType === "touch";
        }}
        onPointerEnter={(event) => {
          touch.current = event.pointerType === "touch";
        }}
        onClick={(event) => {
          event.preventBaseUIHandler();

          if (event.detail === 0 || (canHover && !touch.current)) {
            jump();
          } else {
            setOpen(open ? undefined : freezeRows());
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setOpen({ ...(open ?? freezeRows()), keyboard: true });
          }
        }}
      >
        {bell ? (
          <>
            <Bell size={16} />
            {mostUrgent && (
              <span className="status-count" data-bucket={mostUrgent} data-hollow={!count.unseen}>
                {count.unseen || count.count}
              </span>
            )}
          </>
        ) : (
          counts.map(({ bucket, count, unseen }) => (
            <span key={bucket} data-bucket={bucket} className="status-count" data-hollow={!unseen}>
              {unseen || count}
            </span>
          ))
        )}
      </Popover.Trigger>
      {/* Base UI needs the popup through close to remove the trigger's Tab guards. */}
      <Popover.Portal>
        {open?.sheet && <Popover.Backdrop className="fixed inset-0 z-40 bg-black/25" />}
        <Popover.Positioner
          positionMethod="fixed"
          side={bell || mobile ? "bottom" : "right"}
          align={bell || mobile ? "end" : "start"}
          alignOffset={
            open?.top === undefined
              ? 0
              : open.top - (trigger.current?.getBoundingClientRect().top ?? 0)
          }
          collisionAvoidance={{ side: "none", align: bell || mobile ? "shift" : "none" }}
          collisionPadding={popupMargin}
          className={open?.sheet ? "roster-sheet" : "z-50"}
        >
          <Popover.Popup
            ref={setPopup}
            hidden={!open}
            role={open?.sheet ? "dialog" : "region"}
            aria-label={title}
            initialFocus={false}
            finalFocus={false}
            className="status-popup"
            style={
              open?.top === undefined
                ? undefined
                : { maxHeight: `calc(100dvh - ${open.top + popupMargin}px)` }
            }
          >
            {open && rows && (
              <RosterList
                title={title}
                bell={bell}
                sheet={open.sheet}
                rows={rows}
                latest={latest}
                unknownDevices={unknownDevices}
                navigation={navigation}
                onUpdate={() => setOpen(freezeRows())}
                onEnter={enter}
              />
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function RosterList({
  title,
  bell,
  sheet,
  rows,
  latest,
  unknownDevices,
  navigation,
  onUpdate,
  onEnter,
}: {
  title: string;
  bell: boolean;
  sheet: boolean;
  rows: TerminalStatus[];
  latest: ReadonlyMap<string, TerminalStatus>;
  unknownDevices: { id: string; name: string }[];
  navigation: RosterNavigation;
  onUpdate(): void;
  onEnter(terminal: TerminalStatus): void;
}): ReactElement {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState<TerminalStatus[]>([]);
  const reveal = useRef<string>(undefined);

  const {
    reminders: added,
    others,
    ended,
    visible,
  } = rosterSummary({ latest, reminders: rows, expanded });

  const priority = badgeBuckets.find((bucket) => added.some((row) => row.reminder === bucket));
  const running = others.filter((row) => row.status?.state === "working").length;
  const other = others.length - running;
  const failed = ended.filter((row) => failedSession(row.ended)).length;

  function changeGroup(next: TerminalStatus[], firstNew?: TerminalStatus): void {
    reveal.current = sheet && firstNew ? reportKey(firstNew) : undefined;
    setExpanded(next);
  }

  function renderRow(terminal: TerminalStatus, group: "reminders" | "summary"): ReactElement {
    const key = reportKey(terminal);

    return (
      <TerminalRow
        key={key}
        terminal={terminal}
        ref={(row) => {
          if (row && reveal.current === key) {
            reveal.current = undefined;
            row.scrollIntoView({ block: "nearest" });
          }
        }}
        bell={bell}
        compact={group === "summary"}
        active={navigation.viewing === key}
        reports={navigation.reports}
        onEnter={onEnter}
      />
    );
  }

  return (
    <>
      <div className="status-title">
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {priority && (
          <button type="button" onClick={onUpdate} data-level-text={priority}>
            {t(($) => $.status[`added_${priority}`], {
              count: added.filter((row) => row.reminder === priority).length,
            })}
          </button>
        )}
        {sheet && (
          <Popover.Close aria-label={t(($) => $.common.close)}>
            <X size={16} />
          </Popover.Close>
        )}
      </div>
      <div className="scroll-area min-h-0 overflow-y-auto">
        {rows.map((terminal) => renderRow(terminal, "reminders"))}
        {!rows.length && !unknownDevices.length && (
          <p className="px-2 py-4">{t(($) => $.status.noWaiting)}</p>
        )}
        {unknownDevices.map(({ id, name }) => (
          <p key={id} className="px-2 py-2">
            {t(($) => $.status.unknown, { name })}
          </p>
        ))}
        {(others.length > 0 || ended.length > 0 || visible.length > 0) && (
          <div className="status-groups">
            <SummaryGroup members={others} visible={visible} onChange={changeGroup}>
              {running > 0 && <span>{t(($) => $.status.running, { count: running })}</span>}
              {other > 0 && <span>{t(($) => $.status.other, { count: other })}</span>}
            </SummaryGroup>
            <SummaryGroup
              members={ended}
              visible={visible}
              onChange={changeGroup}
              className="ml-auto"
            >
              <span>{t(($) => $.status.ended, { count: ended.length })}</span>
              {failed > 0 && (
                <span data-level-text="error">{t(($) => $.status.failed, { count: failed })}</span>
              )}
            </SummaryGroup>
          </div>
        )}
        {visible.map((terminal) => renderRow(terminal, "summary"))}
      </div>
    </>
  );
}

function SummaryGroup({
  members,
  visible,
  onChange,
  className,
  children,
}: {
  members: TerminalStatus[];
  visible: TerminalStatus[];
  onChange(rows: TerminalStatus[], firstNew?: TerminalStatus): void;
  className?: string;
  children: ReactNode;
}): ReactElement | null {
  if (!members.length) {
    return null;
  }

  const shown = new Set(visible.map(reportKey));
  const hidden = members.filter((row) => !shown.has(reportKey(row)));
  const expanded = !hidden.length;

  function toggleGroup(): void {
    if (expanded) {
      const closing = new Set(members.map(reportKey));

      onChange(visible.filter((row) => !closing.has(reportKey(row))));
    } else {
      onChange([...visible, ...hidden], hidden.at(0));
    }
  }

  return (
    <button type="button" className={className} aria-expanded={expanded} onClick={toggleGroup}>
      {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      {children}
    </button>
  );
}

function exitCodeLabel(t: TFunction, code: number | null): string {
  return code === null ? t(($) => $.status.exitUnknown) : t(($) => $.status.exit, { code });
}

function TerminalRow({
  ref,
  terminal,
  bell,
  compact,
  active,
  reports,
  onEnter,
}: {
  ref: (row: HTMLDivElement | null) => void;
  terminal: TerminalStatus;
  bell: boolean;
  compact: boolean;
  active: boolean;
  reports: ReportActions;
  onEnter(terminal: TerminalStatus): void;
}): ReactElement {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState<TerminalStatus>();
  const preview = useRef<HTMLSpanElement>(null);
  const { status, name, current, ended } = terminal;
  const report = terminalPreview(terminal);
  const state = status?.state ?? report?.state;
  const message = stripBidiControls(report?.body || report?.title || "");
  let label: string | undefined;
  let level = state;

  if (!current) {
    level = undefined;
    label = t(($) => $.common.offline);
  } else if (terminal.cleanupPending) {
    label = t(($) => $.terminal.cleanupPending);
    level = undefined;
  } else if (ended) {
    if (!compact) {
      label = t(($) => $.status.end);
    } else if (ended.explicit) {
      label = t(($) => $.status.stopped);
    } else {
      label = exitCodeLabel(t, ended.exitCode);
    }

    level = failedSession(ended) ? "error" : undefined;
  } else if (state) {
    label = t(($) => $.status[`level_${state}`]);
  }

  // The note may shrink, wrap or vanish as the program reports. Keep the original hit area.
  useLayoutEffect(() => {
    const note = preview.current;

    if (note) {
      note.style.height = `${note.offsetHeight}px`;
    }
  }, [compact]);

  return (
    <div
      ref={ref}
      className="status-row"
      data-active={active}
      data-expanded={!!expanded}
      data-compact={compact}
      data-offline={!current}
    >
      <button
        className="status-row-main"
        type="button"
        disabled={!current}
        onClick={() => onEnter(terminal)}
        aria-current={active}
      >
        <span className="status-row-label">
          <span
            data-level-text={current ? (terminal.reminder ?? level) : undefined}
            className="status-mark"
            data-state={terminal.reminder ?? state}
            data-solid={current && needsAttention(terminal)}
          />
          <span className="status-names">
            <strong title={name} className="min-w-0 truncate">
              {name}
            </strong>
            {bell && (
              <span className="status-project" title={terminal.workspaceName}>
                {terminal.workspaceName}
              </span>
            )}
          </span>
          <span className="status-word" data-level-text={level}>
            {label}
          </span>
        </span>
        {!compact && (
          <span ref={preview} hidden={!!expanded} className="status-preview">
            {message && report?.programId && t(($) => $.status.childPrefix)}
            {message}
          </span>
        )}
      </button>
      <button
        className="status-expand"
        type="button"
        aria-label={t(($) => $.status.details, { name })}
        aria-expanded={!!expanded}
        onClick={() => {
          if (expanded) {
            setExpanded(undefined);
          } else {
            if (terminal.pendingNotice) {
              reports.expand({ ...terminal, noticeId: terminal.pendingNotice.reportId });
            }

            setExpanded(terminal);
          }
        }}
      >
        {expanded ? <ChevronDown /> : <ChevronRight />}
      </button>
      {expanded && (
        <TerminalDetails
          initial={expanded}
          current={terminal}
          reports={reports}
          compact={compact}
        />
      )}
    </div>
  );
}

function TerminalDetails({
  initial,
  current,
  reports,
  compact,
}: {
  compact: boolean;
  initial: TerminalStatus;
  current: TerminalStatus;
  reports: ReportActions;
}): ReactElement {
  const { t } = useTranslation();
  const { deviceId, workspaceId, sessionId, ended, pendingNotice } = initial;
  const details = useRef<HTMLDivElement>(null);
  const [activity, setActivity] = useState<TerminalActivity>();
  const [reading, setReading] = useState<RecordsReading>();
  const enabled: boolean = current.current && !current.ended && !current.cleanupPending;

  const records = useRead({
    ...programRecords(initial, setReading),
    enabled: enabled && !!initial.summary?.records,
  });

  const timing = useRead({
    enabled,
    foreground: "keep",
    dependencies: [deviceId, workspaceId, sessionId],
    read: ({ signal }) => rpc(deviceId, "sessions.activity", { workspaceId, sessionId }, signal),
    receive: setActivity,
  });

  const rowShowsExitCode = compact && current.current && !ended?.explicit;
  const output = ended?.lastOutputAt ?? activity?.lastOutputAt;
  const error = records.error ?? reading?.error ?? timing.error;

  const stale =
    !current.current ||
    current.status?.reportId !== initial.status?.reportId ||
    current.pendingNotice?.reportId !== pendingNotice?.reportId ||
    current.cleanupPending !== initial.cleanupPending ||
    !!current.ended !== !!ended;

  // Expand once on the user's click. Later replies may need more room, but must
  // not move the next terminal out from under a finger or pointer.
  useLayoutEffect(() => {
    const panel = details.current;

    if (panel) {
      panel.style.height = `${panel.offsetHeight}px`;
    }
  }, []);

  const knownProgram = initial.status?.programId !== undefined;
  const otherPrograms = (initial.summary?.records ?? 0) - Number(knownProgram);
  const loadingPrograms = enabled && !reading && !records.error && otherPrograms > 0;
  const loadingActivity = enabled && !activity && !timing.error;
  const linesForSourceTitleAndMessage = 3;
  const reservedLines = loadingPrograms ? otherPrograms * linesForSourceTitleAndMessage : 0;

  return (
    <div
      ref={details}
      className="status-details overflow-y-auto"
      role="region"
      aria-label={t(($) => $.status.details, { name: initial.name })}
      tabIndex={0}
    >
      <p className="flex justify-between gap-1 text-xs text-muted-foreground">
        <span className="min-w-0">
          {initial.deviceName} · {initial.workspaceName} · {initial.name}
        </span>
        <span className={stale ? "shrink-0" : "invisible shrink-0"}>
          {t(($) => $.status.previous)}
        </span>
      </p>
      {ended && !rowShowsExitCode && <p>{exitCodeLabel(t, ended.exitCode)}</p>}
      {ended && <p>{t(($) => $.status.endedAt, { time: noticeTime(ended.endedAt) })}</p>}
      {statusEntries(initial, reading?.records).map((entry) => {
        let source: string = t(($) => $.status.level_notice);

        if (entry.programId !== undefined) {
          source = entry.programId
            ? `${t(($) => $.status.child)} ${entry.programId}`
            : t(($) => $.status.program);
        }

        return (
          <section key={entry.reportId ?? entry.programId}>
            <p className="text-xs text-muted-foreground">
              {ended && entry.state !== "notice" && t(($) => $.status.beforeExit)}
              {ended && entry.state === "notice" && !pendingNotice && t(($) => $.status.history)}
              {source}
              {entry.app && ` · ${entry.app}`}
              {entry.state && entry.state !== "notice" && (
                <span data-level-text={entry.state}>
                  {" "}
                  · {t(($) => $.status[`level_${entry.state}`])}
                </span>
              )}
              {entry.progress !== undefined && ` · ${entry.progress}%`}
              {entry.receivedAt !== undefined && (
                <time dateTime={new Date(entry.receivedAt).toISOString()}>
                  {" "}
                  · {noticeTime(entry.receivedAt)}
                </time>
              )}
            </p>
            {entry.title && <p className="font-medium">{entry.title}</p>}
            {entry.body && <p className="whitespace-pre-wrap">{entry.body}</p>}
            {pendingNotice &&
              pendingNotice.reportId === entry.reportId &&
              current.pendingNotice?.reportId === pendingNotice.reportId && (
                <Button
                  variant="outline"
                  onClick={() =>
                    reports.handle({
                      deviceId,
                      workspaceId,
                      sessionId,
                      noticeId: pendingNotice.reportId,
                    })
                  }
                >
                  {t(($) => $.status.clear)}
                </Button>
              )}
          </section>
        );
      })}
      {(loadingActivity || loadingPrograms) && (
        <p
          className="max-h-[var(--app-height)] text-xs text-muted-foreground"
          style={{ height: `${reservedLines + Number(loadingActivity)}lh` }}
        >
          {t(($) => $.common.loading)}
        </p>
      )}
      {output !== undefined && (
        <p className="text-xs text-muted-foreground">
          {t(($) => $.status.outputAt, { time: noticeTime(output) })}
        </p>
      )}
      {error !== undefined && <ErrorNotice error={error} />}
    </div>
  );
}
