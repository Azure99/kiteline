import { Popover } from "@base-ui/react/popover";
import type { TFunction } from "i18next";
import { Bell, ChevronDown, ChevronRight, X } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { reportKey, stripBidiControls, type TerminalActivity } from "@kiteline/shared/protocol";
import { ErrorNotice } from "../components/error-notice";
import { Button } from "../components/ui/button";
import { isPointerClick, useRevisionGuard } from "../lib/activation";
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
  runningCount,
  updateRows,
  type BadgeBucket,
  type Roster,
  type RunningCount,
  type TerminalStatus,
} from "./workspace-status";
import { programRecords, statusEntries, type RecordsReading } from "./workspace-status-entries";

const bellHoverDelay: number = 150;
const workspaceHoverDelay: number = 300;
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
  running: TerminalStatus[];
  after?: string;
  opener?: { method: "keyboard" | "tap"; button: HTMLButtonElement };
  triggerTop?: number;
}

function firstRosterControl(popup: HTMLDivElement | null): HTMLElement | null {
  return popup?.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? popup;
}

function hasExplicitlyOpenedRoster(): boolean {
  // Each workspace and the bell expose their own opener. Hover must yield to any of them.
  return document.querySelector("[data-roster-opener]") !== null;
}

function isInsideTrigger(event: MouseEvent<HTMLElement>): boolean {
  // The workspace menu portal bubbles through the row in React, outside its DOM subtree.
  return event.target instanceof Node && event.currentTarget.contains(event.target);
}

interface WorkspaceRow {
  buttonGuard: ReturnType<typeof useRevisionGuard>;
  runningButton: ReactNode;
  badge: ReactNode;
  showTitle: boolean;
  dismissForNavigation(): void;
  onMenuOpenChange(open: boolean): void;
}

export function runningIndicator(
  t: TFunction,
  terminals: readonly TerminalStatus[],
): { label: string; dot: ReactElement } | undefined {
  const { current, previous }: RunningCount = runningCount(terminals);
  const labels: string[] = [];

  if (current) {
    labels.push(t(($) => $.status.runningTerminals, { count: current }));
  }

  if (previous) {
    labels.push(t(($) => $.status.previousRunning, { count: previous }));
  }

  if (labels.length) {
    return {
      label: labels.join(" · "),
      dot: <span className="running-dot" data-offline={!current} aria-hidden="true" />,
    };
  }
}

type RosterLocation =
  | { workspace: string; children(row: WorkspaceRow): ReactElement }
  | { workspace?: undefined; children?: undefined };

export function TerminalRoster({
  workspace,
  children,
  terminals,
  navigation,
  unknownDevices = [],
}: RosterLocation & {
  terminals: readonly TerminalStatus[];
  navigation: RosterNavigation;
  unknownDevices?: { id: string; name: string }[];
}): ReactElement {
  const { t } = useTranslation();
  const canHover = useCanHover();
  const mobile = useMobile();
  const [open, setOpen] = useState<OpenRoster>();
  const trigger = useRef<HTMLElement>(null);
  // A status update can put a different button under a finger before release.
  const buttonGuard: WorkspaceRow["buttonGuard"] = useRevisionGuard(undefined);
  const [popup, setPopup] = useState<HTMLDivElement | null>(null);
  const waitForReentry = useRef<boolean>(false);
  const bell = workspace === undefined;
  const title = workspace ?? t(($) => $.status.all);
  const sheet: boolean = mobile && (!canHover || open?.opener?.method === "tap");
  const atSide: boolean = !bell && !sheet;
  const count = reminderCount(terminals);

  const working: ReturnType<typeof runningIndicator> = bell
    ? undefined
    : runningIndicator(t, terminals);

  const hasRoster: boolean = bell || count.count > 0 || !!working;

  const counts = badgeBuckets
    .map((bucket) => ({
      bucket,
      ...reminderCount(terminals.filter((row) => row.reminder === bucket)),
    }))
    .filter((item) => item.count);

  const mostUrgent: BadgeBucket | undefined =
    counts.find((item) => item.unseen > 0)?.bucket ?? counts.at(0)?.bucket;

  const latest = new Map(terminals.map((row) => [reportKey(row), row]));
  const reminders: TerminalStatus[] = open ? updateRows(open.reminders, latest) : [];
  const running: TerminalStatus[] = open ? updateRows(open.running, latest) : [];

  useLayoutEffect(() => {
    if (open?.opener?.method === "keyboard") {
      firstRosterControl(popup)?.focus();
    }
  }, [open?.opener, popup]);

  useEffect(() => {
    if (!open) {
      return;
    }

    const opener: HTMLButtonElement | undefined = open.opener?.button;

    function closeRoster(): void {
      setOpen(undefined);
    }

    function focusOpener(): void {
      const fallback: HTMLElement | null =
        trigger.current?.querySelector("button") ?? trigger.current;

      (opener?.isConnected ? opener : fallback)?.focus();
    }

    function onKeyDown(event: KeyboardEvent): void {
      const focused: Element | null = document.activeElement;
      const inside: boolean = !!popup?.contains(focused) || !!trigger.current?.contains(focused);

      if (event.key === "Escape") {
        // The focused terminal may interpret Escape as an answer to a pending question.
        event.preventDefault();
        event.stopPropagation();
        closeRoster();

        if (inside) {
          focusOpener();
        }
      } else if (!inside) {
        closeRoster();
      } else if (!sheet && event.key === "Tab" && event.shiftKey) {
        // Base UI only knows the row anchor, not which button opened the list.
        if (focused === firstRosterControl(popup)) {
          event.preventDefault();
          focusOpener();
        } else if (focused === opener) {
          closeRoster();
        }
      }
    }

    document.addEventListener("keydown", onKeyDown, { capture: true });

    if (sheet) {
      window.addEventListener("popstate", closeRoster);
    }

    return () => {
      document.removeEventListener("keydown", onKeyDown, { capture: true });
      window.removeEventListener("popstate", closeRoster);
    };
  }, [open, popup, sheet]);

  const labels = [bell ? t(($) => $.status.nextReminder) : title];

  if (bell && count.count > 0) {
    labels.push(t(($) => $.status.reminders, { count: count.unseen || count.count }));
  } else if (!bell) {
    for (const { bucket, count, unseen } of counts) {
      labels.push(t(($) => $.status[`count_${bucket}`], { count: unseen || count }));
    }
  }

  function freezeRows(): OpenRoster {
    const groups: Roster = roster(terminals, navigation.viewing, navigation.visits);

    return {
      reminders: groups.reminders,
      running: bell ? [] : groups.running,
      triggerTop: bell ? undefined : trigger.current?.getBoundingClientRect().top,
    };
  }

  function enter(terminal: TerminalStatus): void {
    navigation.open(terminal);
    setOpen(undefined);
  }

  function dismissUntilReentry(): void {
    waitForReentry.current = true;
    setOpen(undefined);
  }

  function jump(): void {
    // Only the bell cycles through fixed rows. A workspace count includes new reminders.
    const cycle: OpenRoster | undefined = bell ? open : undefined;
    const frozen: OpenRoster = cycle ?? freezeRows();

    const next: TerminalStatus | undefined = nextReminder(
      cycle ? reminders : frozen.reminders,
      cycle?.after,
    );

    if (!next) {
      setOpen(open ?? frozen);

      return;
    }

    if (bell && canHover) {
      setOpen({ ...frozen, opener: undefined, after: reportKey(next) });
    } else {
      dismissUntilReentry();
    }

    navigation.open(next);
  }

  function openAndFocusRoster(button: HTMLButtonElement): void {
    setOpen({ ...(open ?? freezeRows()), opener: { method: "keyboard", button } });
  }

  function activate(event: MouseEvent<HTMLButtonElement>, target: "reminder" | "running"): void {
    const keyboard: boolean = !isPointerClick(event);

    const touch: boolean =
      event.nativeEvent instanceof PointerEvent && event.nativeEvent.pointerType === "touch";

    if (!keyboard && (!canHover || touch)) {
      const opener: OpenRoster["opener"] = { method: "tap", button: event.currentTarget };

      setOpen(open ? undefined : { ...freezeRows(), opener });
    } else if (target === "reminder") {
      jump();
    } else if (keyboard) {
      openAndFocusRoster(event.currentTarget);
    } else {
      setOpen(open ?? freezeRows());
    }
  }

  function onTriggerKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>): void {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      openAndFocusRoster(event.currentTarget);
    }
  }

  const runningButton: ReactNode = working && (
    <button
      type="button"
      className="workspace-running"
      aria-label={`${title} · ${working.label}`}
      aria-expanded={!!open}
      aria-controls={popup?.id}
      {...buttonGuard}
      // The dot can disappear before touchend reaches the workspace long-press menu.
      onTouchStart={(event) => event.stopPropagation()}
      onClick={(event) => activate(event, "running")}
      onKeyDown={onTriggerKeyDown}
    >
      {working.dot}
    </button>
  );

  const badge: ReactNode = !bell && count.count > 0 && (
    <button
      type="button"
      className="workspace-badge"
      aria-label={labels.join(" · ")}
      aria-expanded={!!open}
      aria-controls={popup?.id}
      {...buttonGuard}
      onClick={(event) => activate(event, "reminder")}
      onKeyDown={onTriggerKeyDown}
    >
      {counts.map(({ bucket, count, unseen }) => (
        <span key={bucket} data-bucket={bucket} className="status-count" data-hollow={!unseen}>
          {unseen || count}
        </span>
      ))}
    </button>
  );

  return (
    <Popover.Root
      open={!!open}
      modal={sheet}
      onOpenChange={(next, details) => {
        if (details.reason === "trigger-hover") {
          const blocked: boolean = next
            ? waitForReentry.current || !hasRoster || hasExplicitlyOpenedRoster()
            : !!open?.opener;

          if (blocked) {
            details.cancel();

            return;
          }
        }

        if (!next && details.reason === "focus-out" && open?.after) {
          details.cancel();

          return;
        }

        setOpen(next ? (open ?? freezeRows()) : undefined);
      }}
    >
      {/* The entire workspace anchors hover. Only its individual buttons are interactive. */}
      <Popover.Trigger
        ref={(element: HTMLElement | null) => {
          trigger.current = element;
        }}
        nativeButton={bell}
        render={
          bell ? undefined : (
            <div
              role="group"
              tabIndex={undefined}
              aria-haspopup={undefined}
              aria-expanded={undefined}
            />
          )
        }
        openOnHover={canHover}
        delay={bell ? bellHoverDelay : workspaceHoverDelay}
        closeDelay={leaveDelay}
        aria-label={bell ? labels.join(" · ") : undefined}
        className={bell ? "reminder-bell" : "flex items-center"}
        onPointerEnter={(event) => {
          if (event.pointerType === "mouse" && isInsideTrigger(event)) {
            waitForReentry.current = false;
          }
        }}
        onMouseMove={(event) => {
          if (!isInsideTrigger(event)) {
            event.preventBaseUIHandler();
          }
        }}
        onClick={(event) => {
          event.preventBaseUIHandler();

          if (bell) {
            activate(event, "reminder");
          }
        }}
        onKeyDown={bell ? onTriggerKeyDown : undefined}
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
          children({
            buttonGuard,
            runningButton,
            badge,
            showTitle: !open,
            dismissForNavigation: dismissUntilReentry,
            onMenuOpenChange(shown: boolean): void {
              if (shown) {
                dismissUntilReentry();
              }
            },
          })
        )}
      </Popover.Trigger>
      {/* Base UI needs the popup through close to remove the trigger's Tab guards. */}
      <Popover.Portal>
        {sheet && <Popover.Backdrop className="fixed inset-0 z-40 bg-black/25" />}
        <Popover.Positioner
          positionMethod="fixed"
          side={atSide ? "right" : "bottom"}
          align={atSide ? "start" : "end"}
          alignOffset={({ side }): number => {
            if (side !== "right" || open?.triggerTop === undefined) {
              return 0;
            }

            // Keep rows still as reports arrive, but recalculate the available room on resize.
            const upperLimit: number = window.innerHeight - minimumListHeight - popupMargin;
            const top: number = Math.max(popupMargin, Math.min(open.triggerTop, upperLimit));

            return top - (trigger.current?.getBoundingClientRect().top ?? 0);
          }}
          collisionAvoidance={{
            side: atSide && mobile ? "flip" : "none",
            align: atSide ? "none" : "shift",
          }}
          collisionPadding={popupMargin}
          className={sheet ? "roster-sheet" : "z-50"}
        >
          <Popover.Popup
            ref={setPopup}
            hidden={!open}
            role={sheet ? "dialog" : "region"}
            aria-label={title}
            initialFocus={false}
            finalFocus={false}
            className="status-popup"
            data-roster-opener={open?.opener?.method}
            // Above the trigger, changing the height would move every visible row.
            style={({ side }): CSSProperties | undefined =>
              side === "top" ? { height: minimumListHeight } : undefined
            }
          >
            {open && (
              <RosterList
                title={title}
                bell={bell}
                sheet={sheet}
                reminders={reminders}
                running={running}
                latest={latest}
                unknownDevices={unknownDevices}
                navigation={navigation}
                onUpdate={() => setOpen({ ...freezeRows(), opener: open.opener })}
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
  reminders,
  running,
  latest,
  unknownDevices,
  navigation,
  onUpdate,
  onEnter,
}: {
  title: string;
  bell: boolean;
  sheet: boolean;
  reminders: TerminalStatus[];
  running: TerminalStatus[];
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
    running: moreRunning,
    others,
    ended,
    visible,
  } = rosterSummary({ latest, fixed: [...reminders, ...running], expanded });

  const priority = badgeBuckets.find((bucket) => added.some((row) => row.reminder === bucket));
  const collapsed: TerminalStatus[] = bell ? [...moreRunning, ...others] : others;
  const { current, previous }: RunningCount = runningCount(running);
  const stillRunning: number = current + previous;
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
        {!priority && !bell && moreRunning.length > 0 && (
          <button type="button" onClick={onUpdate} data-level-text="working">
            {t(($) => $.status.added_working, { count: moreRunning.length })}
          </button>
        )}
        {sheet && (
          <Popover.Close aria-label={t(($) => $.common.close)}>
            <X size={16} />
          </Popover.Close>
        )}
      </div>
      <div className="scroll-area min-h-0 overflow-y-auto">
        {reminders.map((terminal) => renderRow(terminal, "reminders"))}
        {running.length > 0 && (
          <div className="status-groups">
            {stillRunning > 0 && t(($) => $.status.running, { count: stillRunning })}
          </div>
        )}
        {running.map((terminal) => renderRow(terminal, "summary"))}
        {!reminders.length && !running.length && !unknownDevices.length && (
          <p className="px-2 py-4">{t(($) => $.status.noWaiting)}</p>
        )}
        {unknownDevices.map(({ id, name }) => (
          <p key={id} className="px-2 py-2">
            {t(($) => $.status.unknown, { name })}
          </p>
        ))}
        {(collapsed.length > 0 || ended.length > 0 || visible.length > 0) && (
          <div className="status-groups">
            <SummaryGroup members={collapsed} visible={visible} onChange={changeGroup}>
              {bell && moreRunning.length > 0 && (
                <span>{t(($) => $.status.running, { count: moreRunning.length })}</span>
              )}
              {others.length > 0 && (
                <span>{t(($) => $.status.other, { count: others.length })}</span>
              )}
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
