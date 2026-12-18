import { useEffect, useState, type ReactElement } from "react";
import { useRead } from "../lib/use-read";
import { useTranslation } from "react-i18next";
import { ArrowLeft, CalendarClock, Plus, RefreshCw } from "lucide-react";
import type { Device, DeviceTaskSummary, ScheduledTask } from "@kiteline/shared/protocol";
import { api } from "../lib/api";
import { currentPath, navigate, tasksPath, type TasksRoute } from "../lib/navigation";
import { webCompatible, useServerVersion } from "../lib/release";
import { IconButton } from "../components/icon-button";
import { Button } from "../components/ui/button";
import { ErrorNotice } from "../components/error-notice";
import { scheduleSelectClass, TaskEditor } from "./task-editor";
import { TaskDetail } from "./task-detail";
import { RunDetail } from "./run-detail";
import { taskTime } from "./form";
import {
  useBrowserConnection,
  useDeviceDisplayStates,
} from "../devices/use-device-connection-status";

export function TasksPage({
  devices,
  devicesLoaded,
  route,
}: {
  devices: Device[];
  devicesLoaded: boolean;
  route: TasksRoute;
}): ReactElement {
  const { t, i18n } = useTranslation();
  const serverVersion = useServerVersion();
  const { status: connectionStatus } = useBrowserConnection();
  const displayState = useDeviceDisplayStates();
  const [summaries, setSummaries] = useState<DeviceTaskSummary[]>();

  const [editor, setEditor] = useState<{
    deviceId?: string;
    task?: ScheduledTask;
    origin: string;
    filter?: string;
  }>();

  const {
    busy: loading,
    error,
    handle,
    refresh,
  } = useRead({
    enabled: webCompatible(),
    dependencies: [serverVersion],
    read: ({ signal }) => api<{ devices: DeviceTaskSummary[] }>("/api/tasks", { signal }),
    receive(next) {
      setSummaries(next.devices);
    },
  });

  useEffect(() => {
    const changed = (event: WindowEventMap["kiteline:event"]) => {
      const message = event.detail;

      if (message.type === "tasks.changed" || message.type === "devices.changed") {
        handle.queueRefresh();
      }
    };

    window.addEventListener("kiteline:event", changed);

    return () => window.removeEventListener("kiteline:event", changed);
  }, [handle]);

  const selected = devices.find((d) => d.id === route.deviceId);
  const available = summaries !== undefined;

  const summary =
    available && selected && displayState(selected).operable
      ? summaries.find((s) => s.deviceId === route.deviceId)
      : undefined;

  const storageError = summary?.snapshot?.storageError;

  const manageableIds = webCompatible()
    ? devices
        .filter((device) => {
          const group = summaries?.find((item) => item.deviceId === device.id);

          return displayState(device).operable && !group?.snapshot.storageError;
        })
        .map((device) => device.id)
    : [];

  const online = route.deviceId !== undefined && manageableIds.includes(route.deviceId);
  const hasDetail = !!route.deviceId && !!route.taskId;
  const origin = currentPath();

  function select(next: TasksRoute) {
    navigate(tasksPath(next));
  }

  function selectRun(runId: string) {
    if (currentPath() === origin) {
      select({ ...route, runId });
    }
  }

  const filter =
    !devicesLoaded || devices.some((device) => device.id === route.filter)
      ? route.filter
      : undefined;

  useEffect(() => {
    if (devicesLoaded && route.filter && !filter) {
      navigate(tasksPath({ ...route, filter: undefined }));
    }
  }, [route, filter, devicesLoaded]);

  const filtered = devices.filter((device) => !filter || device.id === filter);

  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label={t(($) => $.schedules.title)}>
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2">
        <CalendarClock className="shrink-0 text-muted-foreground" size={18} />
        <h1 className="min-w-0 flex-1 text-base font-semibold">{t(($) => $.schedules.title)}</h1>
        <IconButton
          label={t(($) => $.common.refresh)}
          disabled={loading}
          onClick={() => void refresh()}
        >
          <RefreshCw />
        </IconButton>
        <Button
          disabled={!manageableIds.length}
          onClick={() => setEditor({ deviceId: route.filter, origin, filter: route.filter })}
        >
          <Plus />
          {t(($) => $.schedules.newTask)}
        </Button>
      </header>
      {!!error && (
        <div
          role="alert"
          className="break-words border-b border-border p-3 text-sm text-destructive"
        >
          <ErrorNotice error={error} />
        </div>
      )}
      <div className="flex min-h-0 flex-1">
        <div
          className={`flex min-h-0 w-80 shrink-0 flex-col border-r border-border max-desk:w-full ${hasDetail ? "max-desk:hidden" : ""}`}
        >
          <div className="flex shrink-0 items-center gap-2 border-b border-border p-3">
            <select
              className={`${scheduleSelectClass} min-w-0 flex-1`}
              aria-label={t(($) => $.schedules.device)}
              value={filter ?? ""}
              onChange={(e) => select({ filter: e.target.value || undefined })}
            >
              <option value="">{t(($) => $.schedules.allDevices)}</option>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </div>
          <div className="scroll-area min-h-0 flex-1 overflow-auto">
            {!available && !error && (!devicesLoaded || devices.length > 0) && (
              <p className="p-4 text-sm text-muted-foreground">
                {connectionStatus === "disconnected"
                  ? t(($) => $.common.connectionUnknown)
                  : t(($) => $.common.loading)}
              </p>
            )}
            {devicesLoaded && !devices.length && (
              <p className="p-4 text-sm text-muted-foreground">
                {t(($) => $.credentials.noDevices)}
              </p>
            )}
            {available &&
              summaries &&
              filtered.map((device) => {
                const group = summaries.find((s) => s.deviceId === device.id);

                return (
                  <div key={device.id} className="border-b border-border">
                    <div className="space-y-1 bg-muted px-3 py-2">
                      <p className="break-words text-xs font-medium">{device.name}</p>
                    </div>
                    {!displayState(device).operable ? (
                      <p className="p-3 text-sm text-muted-foreground">
                        {t(($) => $.common[displayState(device).text])}
                      </p>
                    ) : !group?.snapshot ? (
                      <p className="p-3 text-sm text-muted-foreground">
                        {t(($) => $.schedules.unobserved)}
                      </p>
                    ) : group.snapshot.storageError ? (
                      <p role="status" className="p-3 text-sm text-destructive">
                        {t(($) => $.schedules.storageError)}
                      </p>
                    ) : !group.snapshot.items.length ? (
                      <p className="p-3 text-sm text-muted-foreground">
                        {t(($) => $.schedules.noTasks)}
                      </p>
                    ) : (
                      group.snapshot.items.map((task) => {
                        const result = task.currentRun ?? task.latestRun;

                        return (
                          <button
                            key={task.id}
                            className={`block min-h-16 w-full space-y-1 border-t border-border px-3 py-2 text-left ${route.deviceId === device.id && route.taskId === task.id ? "bg-primary-soft shadow-[inset_3px_0_var(--primary)]" : "hover:bg-muted"}`}
                            aria-current={
                              route.deviceId === device.id && route.taskId === task.id
                                ? "true"
                                : undefined
                            }
                            onClick={() =>
                              select({ filter: route.filter, deviceId: device.id, taskId: task.id })
                            }
                          >
                            <span className="block truncate text-sm font-medium" title={task.name}>
                              {task.name}
                            </span>
                            <span className="block truncate text-xs text-muted-foreground">
                              {task.reviewRunId
                                ? t(($) => $.schedules.reviewRequired)
                                : t(($) => $.schedules[`state_${task.state}`])}
                              {result && (
                                <>
                                  {" · "}
                                  <span
                                    className={
                                      result.state === "failed"
                                        ? "text-destructive"
                                        : result.state === "unknown"
                                          ? "text-warning"
                                          : undefined
                                    }
                                  >
                                    {t(($) => $.schedules[`state_${result.state}`])}
                                  </span>
                                </>
                              )}
                            </span>
                            <span className="block text-xs text-muted-foreground">
                              {task.nextRunAt
                                ? t(($) => $.schedules.next, {
                                    time: taskTime(task.nextRunAt, i18n.resolvedLanguage),
                                  })
                                : t(($) => $.schedules.noNext)}
                            </span>
                          </button>
                        );
                      })
                    )}
                  </div>
                );
              })}
          </div>
        </div>
        <div
          className={`flex min-h-0 min-w-0 flex-1 flex-col ${hasDetail ? "" : "max-desk:hidden"}`}
        >
          {hasDetail ? (
            <>
              <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1">
                <IconButton
                  label={
                    route.runId ? t(($) => $.schedules.backTask) : t(($) => $.schedules.backList)
                  }
                  onClick={() =>
                    select(route.runId ? { ...route, runId: undefined } : { filter: route.filter })
                  }
                >
                  <ArrowLeft />
                </IconButton>
                <span className="min-w-0 truncate text-sm">{selected?.name ?? route.deviceId}</span>
              </div>
              {selected && !displayState(selected).operable && !storageError && (
                <p
                  role="status"
                  className="shrink-0 border-b border-border px-4 py-2 text-xs text-muted-foreground"
                >
                  {t(($) => $.common[displayState(selected).text])}
                </p>
              )}
              {storageError ? (
                <p role="status" className="p-4 text-sm text-destructive">
                  {t(($) => $.schedules.storageError)}
                </p>
              ) : route.runId ? (
                <RunDetail
                  key={`${route.deviceId}:${route.taskId}:${route.runId}`}
                  deviceId={route.deviceId!}
                  taskId={route.taskId!}
                  runId={route.runId}
                  online={online}
                />
              ) : (
                <TaskDetail
                  key={`${route.deviceId}:${route.taskId}`}
                  deviceId={route.deviceId!}
                  taskId={route.taskId!}
                  online={online}
                  revision={summary?.snapshot?.revision}
                  onEdit={(task) =>
                    setEditor({ deviceId: route.deviceId, task, origin, filter: route.filter })
                  }
                  onRun={selectRun}
                  onDelete={() => {
                    if (currentPath() === origin) {
                      select({ filter: route.filter });
                    }
                  }}
                />
              )}
            </>
          ) : (
            available &&
            summaries?.some(
              (group) =>
                filtered.some((device) => device.id === group.deviceId) &&
                group.snapshot.items.length,
            ) && (
              <p className="m-auto p-5 text-sm text-muted-foreground">
                {t(($) => $.schedules.chooseTask)}
              </p>
            )
          )}
        </div>
      </div>
      {editor && (
        <TaskEditor
          devices={devices}
          manageableIds={manageableIds}
          initialDeviceId={editor.deviceId}
          task={editor.task}
          onClose={() => setEditor(undefined)}
          onSaved={(deviceId, taskId) => {
            setEditor(undefined);
            handle.queueRefresh();
            if (currentPath() === editor.origin) {
              select({ filter: editor.filter, deviceId, taskId });
            }
          }}
        />
      )}
    </section>
  );
}
