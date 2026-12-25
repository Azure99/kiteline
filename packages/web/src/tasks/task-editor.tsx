import { useRead } from "../lib/use-read";
import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import {
  taskTextLimits,
  type Device,
  type ScheduledTask,
  type ScheduledTaskInput,
} from "@kiteline/shared/protocol";
import { Save } from "lucide-react";
import { ApiError, rpc } from "../lib/api";
import { requestOnRecovery } from "../lib/recovery-request";
import { newId } from "../lib/id";
import { taskResource } from "./read-resource";
import { ErrorNotice } from "../components/error-notice";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Textarea } from "../components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import {
  formSchedule,
  scheduleForm,
  sameSchedule,
  taskChanges,
  taskTextSize,
  taskTime,
  type SchedulePreset,
} from "./form";

export const scheduleSelectClass =
  "min-h-9 w-full min-w-0 rounded border border-border bg-background px-2 text-sm max-desk:min-h-11";

type TaskEditorError = { kind: "cwdRequired" } | { kind: "request"; cause: unknown };

type SchedulePreview = { timezone: string; nextRunAts: string[] };

export function TaskEditor({
  devices,
  manageableIds,
  initialDeviceId,
  task,
  onClose,
  onSaved,
}: {
  devices: Device[];
  manageableIds: string[];
  initialDeviceId?: string;
  task?: ScheduledTask;
  onClose: () => void;
  onSaved: (deviceId: string, taskId: string) => void;
}): ReactElement {
  const { t, i18n } = useTranslation();
  const [deviceId, setDeviceId] = useState(initialDeviceId ?? manageableIds[0] ?? "");
  const device = devices.find((d) => d.id === deviceId);
  const enabled = manageableIds.includes(deviceId);
  const [generatedId] = useState(newId);
  const [customId, setCustomId] = useState("");
  const taskId = task?.id ?? (customId || generatedId);
  const resource = taskResource({ deviceId, taskId });
  const [baseline, setBaseline] = useState(task);
  const [name, setName] = useState(task?.name ?? "");
  const [command, setCommand] = useState(task?.command ?? "");
  const textSize = taskTextSize(name, command);
  const textTooLong = textSize.nameTooLong || textSize.commandTooLong;
  const [cwd, setCwd] = useState(task?.cwd ?? "");
  const [timezone, setTimezone] = useState(task?.timezone ?? "");
  const [form, setForm] = useState(() => scheduleForm(task?.schedule));
  const initialOnce = useRef(form.once);
  const [receivedPreview, setPreview] = useState<SchedulePreview>();
  const [error, setError] = useState<TaskEditorError>();
  const [current, setCurrent] = useState<ScheduledTask>();
  const [readingCurrent, setReadingCurrent] = useState(false);
  const [currentError, setCurrentError] = useState<unknown>();
  const currentRequest = useRef<AbortController>(undefined);
  const [busy, setBusy] = useState(false);

  const requestError =
    error?.kind === "request" && error.cause instanceof ApiError ? error.cause : undefined;

  const uncertain = requestError?.outcome === "unknown";
  const conflict = !!baseline && requestError?.code === "conflict";
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;

    return () => {
      alive.current = false;
      currentRequest.current?.abort();
    };
  }, []);

  const schedule = useMemo(
    () => formSchedule(form, task?.schedule, initialOnce.current),
    [form, task?.schedule],
  );

  useEffect(() => {
    setPreview(undefined);
  }, [deviceId, schedule, timezone]);

  let unchangedOncePreview: SchedulePreview | undefined;

  if (schedule?.kind === "once" && baseline) {
    const unchanged = sameSchedule(baseline.schedule, schedule);
    const elapsed = new Date(schedule.at).valueOf() <= Date.now();

    if (unchanged && elapsed) {
      unchangedOncePreview = { timezone: timezone || baseline.timezone, nextRunAts: [] };
    }
  }

  const preview = unchangedOncePreview ?? receivedPreview;

  const { error: previewReadError, handle: previewRead } = useRead({
    enabled: !!schedule && enabled && unchangedOncePreview === undefined,
    resource,
    dependencies: [deviceId, schedule, timezone, baseline?.schedule, baseline?.timezone],
    read: async ({ signal, wait }) => {
      if (!schedule) {
        throw new Error("A task schedule is required for preview");
      }

      await wait(250);

      return rpc(deviceId, "tasks.preview", { schedule, timezone: timezone || undefined }, signal);
    },
    receive(value) {
      setPreview(value);
    },
  });

  const previewError = unchangedOncePreview ? undefined : previewReadError;

  async function readCurrent(): Promise<void> {
    if (!enabled || readingCurrent || busy) {
      return;
    }

    const request = new AbortController();

    currentRequest.current = request;
    setReadingCurrent(true);
    setCurrent(undefined);
    setCurrentError(undefined);
    try {
      const result = await requestOnRecovery({
        signal: request.signal,
        request: (signal) => rpc(deviceId, "tasks.get", { taskId }, signal),
      });

      if (!alive.current || currentRequest.current !== request) {
        return;
      }

      setCurrent(result);

      // A task with this ID could have existed before the unconfirmed creation.
      if (baseline) {
        setBaseline(result);
        setError(undefined);
      }
    } catch (cause) {
      if (alive.current && currentRequest.current === request) {
        setCurrentError(cause);
      }
    } finally {
      if (currentRequest.current === request) {
        currentRequest.current = undefined;
        if (alive.current) {
          setReadingCurrent(false);
        }
      }
    }
  }

  async function save(): Promise<void> {
    if (!schedule || !enabled || busy || uncertain || textTooLong) {
      return;
    }

    if (baseline && !cwd) {
      setError({ kind: "cwdRequired" });

      return;
    }

    const finish = previewRead.beginWrite();

    currentRequest.current?.abort();
    currentRequest.current = undefined;
    setReadingCurrent(false);
    setBusy(true);
    setError(undefined);
    try {
      const input: ScheduledTaskInput = {
        name,
        command,
        cwd: cwd || undefined,
        timezone: timezone || preview?.timezone,
        schedule,
      };

      if (baseline) {
        await rpc(deviceId, "tasks.update", {
          taskId,
          expectedRevision: baseline.revision,
          changes: taskChanges(baseline, input),
        });
      } else {
        await rpc(deviceId, "tasks.create", { taskId, input });
      }

      if (alive.current) {
        onSaved(deviceId, taskId);
      }
    } catch (cause) {
      setError({ kind: "request", cause });
    } finally {
      setBusy(false);
      void finish();
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) {
          onClose();
        }
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {task ? t(($) => $.schedules.editTask) : t(($) => $.schedules.newTask)}
          </DialogTitle>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <div className="scroll-area min-h-0 overflow-auto p-5">
            <fieldset disabled={busy || uncertain} className="min-w-0 space-y-4">
              <label className="block space-y-1 text-sm">
                <span>{t(($) => $.schedules.device)}</span>
                <select
                  className={scheduleSelectClass}
                  value={deviceId}
                  disabled={!!baseline}
                  required
                  onChange={(event) => {
                    currentRequest.current?.abort();
                    currentRequest.current = undefined;
                    setReadingCurrent(false);
                    setCurrentError(undefined);
                    setDeviceId(event.target.value);
                    setTimezone("");
                  }}
                >
                  <option value="" disabled>
                    {t(($) => $.schedules.device)}
                  </option>
                  {devices.map((d) => (
                    <option key={d.id} value={d.id} disabled={!manageableIds.includes(d.id)}>
                      {d.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block space-y-1 text-sm">
                <span>{t(($) => $.common.name)}</span>
                <Input
                  aria-label={t(($) => $.common.name)}
                  aria-invalid={textSize.nameTooLong || undefined}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                />
                <p
                  className={
                    textSize.nameTooLong
                      ? "text-xs text-destructive"
                      : "text-xs text-muted-foreground"
                  }
                >
                  {t(($) => $.schedules.textBytes, {
                    bytes: textSize.nameBytes,
                    limit: taskTextLimits.nameBytes,
                  })}
                  {textSize.nameTooLong && ` · ${t(($) => $.schedules.textTooLong)}`}
                </p>
              </label>
              {!task && (
                <label className="block space-y-1 text-sm">
                  <span>{t(($) => $.schedules.taskId)}</span>
                  <Input
                    value={customId}
                    onChange={(event) => setCustomId(event.target.value)}
                    placeholder={generatedId}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
              )}
              <label className="block space-y-1 text-sm">
                <span>{t(($) => $.schedules.schedule)}</span>
                <select
                  className={scheduleSelectClass}
                  value={form.preset}
                  onChange={(e) => setForm({ ...form, preset: e.target.value as SchedulePreset })}
                >
                  {(["once", "hourly", "daily", "weekly", "cron"] as const).map((kind) => (
                    <option key={kind} value={kind}>
                      {t(($) => $.schedules[kind])}
                    </option>
                  ))}
                </select>
              </label>
              {form.preset === "once" && (
                <label className="block space-y-1 text-sm">
                  <span>{t(($) => $.schedules.onceTime)}</span>
                  <Input
                    type="datetime-local"
                    value={form.once}
                    required
                    onChange={(e) => setForm({ ...form, once: e.target.value })}
                  />
                </label>
              )}
              {(form.preset === "daily" || form.preset === "weekly") && (
                <label className="block space-y-1 text-sm">
                  <span>{t(($) => $.schedules.time)}</span>
                  <Input
                    type="time"
                    value={form.time}
                    required
                    onChange={(e) => setForm({ ...form, time: e.target.value })}
                  />
                </label>
              )}
              {form.preset === "weekly" && (
                <label className="block space-y-1 text-sm">
                  <span>{t(($) => $.schedules.weekday)}</span>
                  <select
                    className={scheduleSelectClass}
                    value={form.weekday}
                    onChange={(e) => setForm({ ...form, weekday: e.target.value })}
                  >
                    {(["1", "2", "3", "4", "5", "6", "0"] as const).map((day) => (
                      <option key={day} value={day}>
                        {t(($) => $.schedules[`weekday_${day}`])}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {form.preset === "cron" && (
                <label className="block space-y-1 text-sm">
                  <span>{t(($) => $.schedules.cron)}</span>
                  <Input
                    className="font-mono"
                    value={form.cron}
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    required
                    onChange={(e) => setForm({ ...form, cron: e.target.value })}
                  />
                </label>
              )}
              <label className="block space-y-1 text-sm">
                <span>{t(($) => $.schedules.command)}</span>
                <Textarea
                  aria-label={t(($) => $.schedules.command)}
                  aria-invalid={textSize.commandTooLong || undefined}
                  className="min-h-24 font-mono"
                  value={command}
                  required
                  onChange={(e) => setCommand(e.target.value)}
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                />
                <p
                  className={
                    textSize.commandTooLong
                      ? "text-xs text-destructive"
                      : "text-xs text-muted-foreground"
                  }
                >
                  {t(($) => $.schedules.textBytes, {
                    bytes: textSize.commandBytes,
                    limit: taskTextLimits.commandBytes,
                  })}
                  {textSize.commandTooLong && ` · ${t(($) => $.schedules.textTooLong)}`}
                </p>
              </label>
              <details className="text-sm">
                <summary className="min-h-9 cursor-pointer py-2">
                  {t(($) => $.schedules.advanced)}
                </summary>
                <div className="mt-2 space-y-3">
                  <label className="block space-y-1">
                    <span>{t(($) => $.schedules.cwd)}</span>
                    <Input
                      value={cwd}
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      placeholder={t(($) => $.schedules.home)}
                      onChange={(e) => setCwd(e.target.value)}
                    />
                  </label>
                  {!!device?.snapshot?.workspaces.length && (
                    <select
                      aria-label={t(($) => $.schedules.fromWorkspace)}
                      className={scheduleSelectClass}
                      value=""
                      onChange={(e) => setCwd(e.target.value)}
                    >
                      <option value="">{t(($) => $.schedules.fromWorkspace)}</option>
                      {device.snapshot.workspaces.map((w) => (
                        <option key={w.id} value={w.path}>
                          {w.name} · {w.path}
                        </option>
                      ))}
                    </select>
                  )}
                  <label className="block space-y-1">
                    <span>{t(($) => $.schedules.timezone)}</span>
                    <Input
                      value={timezone}
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      placeholder={preview?.timezone ?? t(($) => $.schedules.deviceTimezone)}
                      onChange={(e) => setTimezone(e.target.value)}
                    />
                  </label>
                </div>
              </details>
              {preview && (
                <div className="space-y-1 text-xs text-muted-foreground">
                  <p>{t(($) => $.schedules.preview)}</p>
                  {preview.nextRunAts.slice(0, 3).map((at) => (
                    <p key={at}>{taskTime(at, i18n.resolvedLanguage)}</p>
                  ))}
                  {!preview.nextRunAts.length && <p>{t(($) => $.schedules.noNext)}</p>}
                </div>
              )}
              {!!(schedule === null || previewError) && (
                <div className="break-words text-sm text-destructive" role="alert">
                  {schedule === null ? (
                    t(($) => $.schedules.invalidLocalTime)
                  ) : (
                    <ErrorNotice error={previewError} />
                  )}
                </div>
              )}
            </fieldset>
          </div>
          <div className="scroll-area max-h-[min(16rem,40dvh)] shrink-0 overflow-auto break-words px-5">
            {!!error && (
              <div className="pb-3 text-sm text-destructive" role="alert">
                {error.kind === "cwdRequired" ? (
                  t(($) => $.schedules.cwdRequired)
                ) : (
                  <ErrorNotice error={error.cause} />
                )}
                {(uncertain || conflict) && (
                  <div className="mt-2 space-y-2">
                    <p>
                      {uncertain
                        ? `${t(($) => $.schedules.taskId)}: ${taskId}`
                        : t(($) => $.schedules.conflict)}
                    </p>
                    <Button
                      variant="outline"
                      disabled={busy || readingCurrent || !enabled}
                      onClick={readCurrent}
                    >
                      {uncertain
                        ? t(($) => $.schedules.queryResult)
                        : t(($) => $.schedules.readCurrent)}
                    </Button>
                  </div>
                )}
              </div>
            )}
            {!!currentError && (
              <div className="pb-3 text-sm text-destructive" role="alert">
                <ErrorNotice error={currentError} />
              </div>
            )}
            {current && (
              <details className="pb-3 text-xs">
                <summary>
                  {baseline
                    ? t(($) => $.schedules.currentDefinition)
                    : t(($) => $.schedules.unconfirmedDefinition)}
                </summary>
                <dl className="space-y-2 break-words">
                  <div>
                    <dt>{t(($) => $.common.name)}</dt>
                    <dd>{current.name}</dd>
                  </div>
                  <div>
                    <dt>{t(($) => $.schedules.command)}</dt>
                    <dd className="whitespace-pre-wrap font-mono">{current.command}</dd>
                  </div>
                  <div>
                    <dt>{t(($) => $.schedules.cwd)}</dt>
                    <dd>{current.cwd}</dd>
                  </div>
                  <div>
                    <dt>{t(($) => $.schedules.schedule)}</dt>
                    <dd>
                      {current.schedule.kind === "cron"
                        ? current.schedule.expression
                        : taskTime(current.schedule.at, i18n.resolvedLanguage)}
                    </dd>
                  </div>
                  <div>
                    <dt>{t(($) => $.schedules.timezone)}</dt>
                    <dd>{current.timezone}</dd>
                  </div>
                </dl>
              </details>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={onClose}>
              {t(($) => $.common.cancel)}
            </Button>
            <Button
              type="submit"
              disabled={busy || !enabled || !schedule || uncertain || !!previewError || textTooLong}
            >
              <Save />
              {t(($) => $.common.save)}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
