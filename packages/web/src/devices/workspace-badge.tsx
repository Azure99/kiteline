import { useDeviceDisplayStates } from "./use-device-connection-status";
import { Popover } from "@base-ui/react/popover";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { Device, ProgramStatusRecord } from "@kiteline/shared/protocol";
import { ErrorNotice } from "../components/error-notice";
import { apiError, rpc } from "../lib/api";
import type { ReadOptions, ReadSnapshot } from "../lib/read-controller";
import { useRead, type ReadRegistration } from "../lib/use-read";
import {
  badgeBuckets,
  badgeCounts,
  type TerminalStatus,
  type WorkspaceStatus,
} from "./workspace-status";
import { entryState, statusEntries, type StatusEntry } from "./workspace-status-entries";
import { Button } from "../components/ui/button";
import { noticeTime, type ReportActions, type ReceivedReport } from "../terminal/reports";
import { SessionListErrorSlot, type SessionListErrorPresentation } from "./session-list-error";

type Translate = ReturnType<typeof useTranslation>["t"];

export function WorkspaceBadge({
  name,
  reportActions,
  status,
  onOpen,
  deviceId,
  sessionListErrors,
}: {
  name: string;
  reportActions: ReportActions;
  status: WorkspaceStatus;
  onOpen(terminal: TerminalStatus): void;
  deviceId: string;
  sessionListErrors: SessionListErrorPresentation;
}): ReactElement | null {
  const { t } = useTranslation();
  const displayState = useDeviceDisplayStates();
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<{ terminal: TerminalStatus; reading?: RecordsReading }>();
  const list = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<string | undefined>(undefined);
  const counts = badgeCounts(status);
  const present = badgeBuckets.filter((bucket) => counts[bucket]);
  const visible = present.length > 0;

  const selected = status.terminals.find(
    (terminal) => terminal.sessionId === detail?.terminal.sessionId,
  );

  useEffect(() => {
    if (!visible) {
      setOpen(false);
      setDetail(undefined);
    } else if (detail && !selected) {
      setDetail(undefined);
    }
  }, [visible, detail, selected]);

  useLayoutEffect(() => {
    if (detail || !returnFocus.current) {
      return;
    }

    const sessionId = returnFocus.current;

    returnFocus.current = undefined;
    // Restore within the commit so the popup's removed-element recovery does not take focus.
    list.current?.querySelector<HTMLElement>(`[data-detail="${sessionId}"]`)?.focus();
  }, [detail]);

  if (!visible) {
    return null;
  }

  const label = [
    name,
    ...present.map((bucket) => t(($) => $.status[`count_${bucket}`], { count: counts[bucket] })),
  ].join(" · ");

  function back(sessionId: string) {
    returnFocus.current = sessionId;
    setDetail(undefined);
  }

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next, details) => {
        // Opening a detail is a click; a pointer drifting out while selecting must not close it.
        if (!next && selected && details.reason === "trigger-hover") {
          details.cancel();

          return;
        }

        setOpen(next);
        if (!next) {
          setDetail(undefined);
        }
      }}
    >
      <Popover.Trigger
        openOnHover
        delay={150}
        closeDelay={200}
        aria-label={label}
        data-stale={status.stale ? "" : undefined}
        className="workspace-badge"
      >
        {present.map((bucket) => (
          <span key={bucket} className="status-count" data-bucket={bucket}>
            {counts[bucket]}
          </span>
        ))}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="right" align="start" sideOffset={6} className="z-50">
          <Popover.Popup className="status-popup">
            {open && (
              <SessionListErrorSlot
                deviceId={deviceId}
                location="badge"
                presentation={sessionListErrors}
                className="flex items-start gap-2 px-2 pb-1 text-xs text-destructive empty:hidden"
              />
            )}
            {selected ? (
              <TerminalDetail
                key={selected.sessionId}
                terminal={{ ...detail!.terminal, current: selected.current, read: selected.read }}
                replaced={detail!.terminal.report?.noticeId !== selected.report?.noticeId}
                onHandle={reportActions.handle}
                initialReading={detail!.reading}
                offline={status.offline}
                device={status.device}
                onBack={() => back(selected.sessionId)}
                onOpen={onOpen}
              />
            ) : (
              open && (
                <div ref={list}>
                  {status.offline && (
                    <p className="px-2 pb-1 text-xs text-muted-foreground">
                      {t(
                        ($) =>
                          $.common[
                            displayState(status.device ?? status.terminals[0]!.deviceId).text
                          ],
                      )}
                    </p>
                  )}
                  {status.terminals.map((terminal) => (
                    <TerminalRow
                      key={terminal.sessionId}
                      terminal={terminal}
                      onOpen={onOpen}
                      onDetail={(reading) => {
                        if (terminal.report) {
                          reportActions.expand(terminal.report);
                        }

                        setDetail({ terminal, reading });
                      }}
                    />
                  ))}
                </div>
              )
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function stateLabel(t: Translate, state: ProgramStatusRecord["state"]) {
  return t(($) => $.status[`level_${state}`]);
}

function entryLabel(t: Translate, lead: StatusEntry | undefined, terminal: TerminalStatus) {
  const state = entryState(lead);

  if (state === "notice") {
    return t(($) =>
      terminal.report?.notice.state === "blocked" ? $.status.noticeBlocked : $.status.notice,
    );
  }

  const root =
    lead?.type === "program" ? lead.record.id === "" : state === terminal.summary?.rootState;

  const source = t(($) => (root ? $.status.program : $.status.child));

  const label =
    lead?.type === "program" && state === "blocked" && lead.record.kind
      ? t(($) => $.status[`kind_${lead.record.kind!}`])
      : stateLabel(t, state);

  return `${source} · ${label}`;
}

/** Keep notification and current state separate even if their messages match. */
function TerminalRow({
  terminal,
  onOpen,
  onDetail,
}: {
  terminal: TerminalStatus;
  onOpen(terminal: TerminalStatus): void;
  onDetail(reading?: RecordsReading): void;
}): ReactElement {
  const { t } = useTranslation();

  const { reading, error, busy, hasCurrentReading, currentEntry } = useRecords(terminal, {
    followSummary: true,
  });

  const { lead, preview, more } = statusEntries(terminal, reading?.records);
  const pending = terminal.current && !reading && busy;

  // A failed body read leaves the summary visible with its previous-state styling.
  const stale =
    ((!terminal.current || !hasCurrentReading) && Boolean(terminal.summary?.states.length)) ||
    error !== undefined;

  const state = entryState(lead);
  const count = pending ? 0 : more;
  const lines = pending || preview || count ? 2 : 1;

  return (
    <div className="status-row" data-lines={lines} data-stale={stale ? "" : undefined}>
      <Popover.Close className="status-row-main" onClick={() => onOpen(terminal)}>
        {terminal.report && (
          <>
            <span className="status-row-preview text-foreground">
              {terminal.report.notice.body || terminal.report.notice.title}
            </span>
            <span className="status-row-preview">
              {terminal.report.notice.body && terminal.report.notice.title && (
                <>{terminal.report.notice.title} · </>
              )}
              {t(($) => $.status.notice)} · {noticeTime(terminal.report.receivedAt)}
            </span>
          </>
        )}
        {preview && <span className="status-row-preview">{preview}</span>}
        <span className="status-row-name">{terminal.name}</span>
        <span className="status-row-state" data-level-text={state}>
          {entryLabel(t, lead, terminal)}
        </span>
      </Popover.Close>
      <button
        type="button"
        key={terminal.report?.noticeId}
        className="status-row-detail"
        data-detail={terminal.sessionId}
        aria-label={
          count
            ? t(($) => $.status.detailsMore, { name: terminal.name, count })
            : t(($) => $.status.details, { name: terminal.name })
        }
        onClick={() => onDetail(currentEntry())}
      >
        <ChevronRight />
        {count > 0 && (
          <span title={t(($) => $.status.moreItems, { count })}>
            {t(($) => $.status.moreCount, { count })}
          </span>
        )}
      </button>
    </div>
  );
}

export interface RecordsReading {
  records?: ProgramStatusRecord[];
  error?: unknown;
}

export class ProgramRecordsEntry {
  constructor(public current?: RecordsReading) {}

  readOptions({
    terminal,
    revision,
    followSummary = false,
    receive,
  }: {
    terminal: TerminalStatus;
    revision: string;
    followSummary?: boolean;
    receive(reading: RecordsReading): void;
  }): ReadOptions<RecordsReading> {
    if (!terminal.current) {
      this.current = undefined;
    }

    const { deviceId, workspaceId, sessionId } = terminal;
    const retained = !followSummary ? this.current : undefined;

    return {
      enabled: terminal.current,
      dependencies: [deviceId, workspaceId, sessionId, revision],
      initialResult: retained ? { value: retained } : undefined,
      foreground: retained ? "keep" : undefined,
      recovered: () => {
        this.current = undefined;
      },
      read: async ({ signal }) => {
        const snapshot = await rpc(
          deviceId,
          "sessions.snapshot",
          { workspaceId, sessionId },
          signal,
        );

        if (snapshot.reason === "ended") {
          const value: RecordsReading = { records: snapshot.snapshot?.programStatus };

          if (snapshot.snapshotError) {
            value.error = apiError(snapshot.snapshotError);
          }

          return value;
        }

        return { records: snapshot.programStatus };
      },
      receive: (value) => {
        this.current = value;
        receive(value);
      },
    };
  }

  currentEntry(
    snapshot: ReadSnapshot,
    rendered: RecordsReading | undefined,
  ): RecordsReading | undefined {
    if (!snapshot.valid) {
      return;
    }

    // A receive can precede React's commit; don't seed a detail with the older rendered value.
    if (this.current !== rendered) {
      return;
    }

    return rendered;
  }
}

/** List changes start a new reading; a detail retains its entry reading until reconnection. */
function useRecords(
  terminal: TerminalStatus,
  {
    followSummary = false,
    initialReading,
  }: { followSummary?: boolean; initialReading?: RecordsReading } = {},
): {
  reading: RecordsReading | undefined;
  error: unknown;
  busy: boolean;
  hasCurrentReading: boolean;
  currentEntry: () => RecordsReading | undefined;
} {
  const { current } = terminal;

  const revision = followSummary
    ? JSON.stringify([
        terminal.summary?.states,
        terminal.summary?.records,
        terminal.report?.noticeId,
      ])
    : "";

  const [reading, setReading] = useState<{ revision: string; value?: RecordsReading }>(() => ({
    revision,
    value: current ? initialReading : undefined,
  }));

  const [entry] = useState(() => new ProgramRecordsEntry(current ? initialReading : undefined));
  const { workspaceId, sessionId, read: source } = terminal;

  const registration = useMemo<ReadRegistration | undefined>(() => {
    if (!source) {
      return;
    }

    return {
      register: (options) => source.register(workspaceId, sessionId, options),
      update: (handle, options) => source.update(handle, workspaceId, sessionId, options),
      dispose: (handle) => source.forget(handle),
    };
  }, [source, workspaceId, sessionId]);

  const records = useRead(
    entry.readOptions({
      terminal,
      revision,
      followSummary,
      receive(value) {
        setReading({ revision, value });
      },
    }),
    registration,
  );

  // Hide a previous summary's body in the render that schedules its replacement read.
  const value = reading.revision === revision ? reading.value : undefined;

  return {
    reading: value,
    error: records.error ?? value?.error,
    busy: records.busy,
    hasCurrentReading: records.valid,
    currentEntry: () => entry.currentEntry(records.handle.snapshot(), value),
  };
}

function TerminalDetail({
  device,
  terminal,
  initialReading,
  replaced,
  onHandle,
  offline,
  onBack,
  onOpen,
}: {
  terminal: TerminalStatus;
  initialReading?: RecordsReading;
  replaced: boolean;
  onHandle(report: ReceivedReport): void;
  device?: Device;
  offline: boolean;
  onBack(): void;
  onOpen(terminal: TerminalStatus): void;
}): ReactElement {
  const { t } = useTranslation();
  const displayState = useDeviceDisplayStates();
  const { reading, error, hasCurrentReading } = useRecords(terminal, { initialReading });
  const { entries } = statusEntries(terminal, reading?.records);

  const stale =
    (!terminal.current || !hasCurrentReading) && Boolean(terminal.summary?.states.length);

  return (
    <div className="status-detail">
      <div className="status-detail-head">
        <button
          type="button"
          className="status-back"
          aria-label={t(($) => $.status.back)}
          autoFocus
          onClick={onBack}
        >
          <ChevronLeft />
        </button>
        <span className="min-w-0 flex-1 truncate font-medium">{terminal.name}</span>
        {(offline || stale) && (
          <span className="text-xs text-muted-foreground">
            {offline
              ? t(($) => $.common[displayState(device ?? terminal.deviceId).text])
              : t(($) => $.status.previous)}
          </span>
        )}
        <Popover.Close className="status-open" onClick={() => onOpen(terminal)}>
          {t(($) => $.status.openTerminal)}
        </Popover.Close>
      </div>
      {error !== undefined && (
        <div className="px-2 text-xs text-destructive" role="alert">
          <ErrorNotice error={error} />
        </div>
      )}
      {terminal.report && (
        <section key={terminal.report.noticeId} className="status-record">
          {terminal.report.notice.body && (
            <StatusMessage
              name={terminal.report.notice.title || terminal.name}
              text={terminal.report.notice.body}
            />
          )}
          {terminal.report.notice.title && (
            <p className="font-medium">{terminal.report.notice.title}</p>
          )}
          <ReportLine report={terminal.report} />
          {replaced ? (
            <Button variant="outline" onClick={onBack}>
              {t(($) => $.status.updatedNotice)}
            </Button>
          ) : (
            <Button
              variant="outline"
              onClick={() => {
                onHandle(terminal.report!);
                onBack();
              }}
            >
              {t(($) => $.status.handled)}
            </Button>
          )}
        </section>
      )}
      {entries.map((entry) => {
        if (entry.type === "report") {
          return null;
        }

        if (entry.type === "summary") {
          return (
            <section key="summary" className="status-record" data-stale={stale ? "" : undefined}>
              <p className="text-xs">
                {entry.states.map((state) => (
                  <span key={state} className="mr-2" data-level-text={state}>
                    {stateLabel(t, state)}
                  </span>
                ))}
              </p>
            </section>
          );
        }

        const { record } = entry;

        return (
          <section key={`program:${record.id}`} className="status-record">
            {record.msg && <StatusMessage name={record.title || terminal.name} text={record.msg} />}
            {record.title && <p className="font-medium">{record.title}</p>}
            <p className="text-xs" data-level-text={record.state}>
              {entryLabel(t, entry, terminal)}
              {record.id && <span> · {record.id}</span>}
              {record.progress !== undefined && ` ${record.progress}%`}
              {entry.app && <span className="text-muted-foreground"> · {entry.app}</span>}
            </p>
          </section>
        );
      })}
    </div>
  );
}

/** The historical notification's kind and server receipt time. */
function ReportLine({ report }: { report: ReceivedReport }) {
  const { t } = useTranslation();

  return (
    <p className="text-xs text-muted-foreground">
      {t(($) => (report.notice.state === "blocked" ? $.status.noticeBlocked : $.status.notice))}{" "}
      <time dateTime={new Date(report.receivedAt).toISOString()}>
        {noticeTime(report.receivedAt)}
      </time>
    </p>
  );
}

function StatusMessage({ name, text }: { name: string; text: string }) {
  const { t } = useTranslation();
  const message = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const element = message.current!;
    let previousWidth = -1;

    function fitHeight() {
      const width = element.clientWidth;

      if (width === previousWidth) {
        return;
      }

      previousWidth = width;
      element.style.height = "0px";
      element.style.height = `${element.scrollHeight}px`;
    }

    fitHeight();
    const observer = new ResizeObserver(fitHeight);

    observer.observe(element);

    return () => observer.disconnect();
  }, [text]);

  return (
    <textarea
      ref={message}
      className="status-message"
      aria-label={t(($) => $.status.details, { name })}
      readOnly
      rows={1}
      wrap="soft"
      value={text}
    />
  );
}
