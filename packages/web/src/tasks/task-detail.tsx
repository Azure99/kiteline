import { useRead } from "../lib/use-read";
import { useDeviceDisplayStates } from "../devices/use-device-connection-status";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronRight, Pause, Pencil, Play, RefreshCw, Trash2 } from "lucide-react";
import type { ScheduledTask, TaskRunSummary } from "@kiteline/shared/protocol";
import { ApiError, rpc } from "../lib/api";
import { newId } from "../lib/id";
import { Button } from "../components/ui/button";
import { IconButton } from "../components/icon-button";
import { ErrorNotice } from "../components/error-notice";
import { taskTime } from "./form";
import { taskResource } from "./read-resource";
import { TaskHistory, type TaskHistoryResult } from "./task-history";

type TaskStateAction = "acknowledge" | "pause" | "resume";

function taskStateAction(task: ScheduledTask): TaskStateAction {
  if (task.reviewRunId) {
    return "acknowledge";
  }

  return task.state === "active" ? "pause" : "resume";
}

function taskStateIcon(action: TaskStateAction): ReactElement {
  if (action === "acknowledge") {
    return <Check />;
  }

  return action === "pause" ? <Pause /> : <Play />;
}

export function runStateClass(run: TaskRunSummary): string | undefined {
  if (run.state === "failed") {
    return "text-destructive";
  }

  return run.state === "unknown" ? "text-warning" : undefined;
}

export function TaskDetail({
  deviceId,
  taskId,
  online,
  revision,
  onEdit,
  onRun,
  onDelete,
}: {
  deviceId: string;
  taskId: string;
  online: boolean;
  revision?: number;
  onEdit: (task: ScheduledTask) => void;
  onRun: (runId: string) => void;
  onDelete: () => void;
}): ReactElement {
  const { t, i18n } = useTranslation();
  const displayState = useDeviceDisplayStates()(deviceId);
  const [task, setTask] = useState<ScheduledTask>();
  const [runs, setRuns] = useState<TaskHistoryResult>();
  const [actionError, setActionError] = useState<unknown>();
  const [uncertainRun, setUncertainRun] = useState<string>();
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const [historyPages] = useState(() => new TaskHistory(deviceId, taskId));

  const {
    busy: loadingHistory,
    error,
    handle,
    refresh,
  } = useRead({
    enabled: online,
    resource: taskResource({ deviceId, taskId }),
    dependencies: [deviceId, taskId, revision],
    read: async ({ signal }) => {
      const [definition, history] = await Promise.all([
        rpc(deviceId, "tasks.get", { taskId }, signal),
        historyPages.read(runs?.items.length ?? 0, signal),
      ]);

      return { definition, history };
    },
    receive({ definition, history }) {
      historyPages.consumeMoreTarget();
      setTask(definition);
      setRuns(history);
    },
  });

  useEffect(() => {
    alive.current = true;

    return () => {
      alive.current = false;
    };
  }, []);

  function more(): void {
    if (!task || !runs || loadingHistory) {
      return;
    }

    historyPages.requestMore(runs.items.length);
    void refresh();
  }

  function taskStateLabel(action: TaskStateAction): string {
    if (action === "acknowledge") {
      return t(($) => $.schedules.confirmReview);
    }

    return t(($) => $.schedules[action]);
  }

  async function act(kind: "run" | "pause" | "resume" | "acknowledge" | "delete"): Promise<void> {
    if (!task || busy || !online) {
      return;
    }

    const confirmation = [
      kind === "delete" ? t(($) => $.schedules.deleteConfirm, { name: task.name }) : "",
      (kind === "delete" || kind === "acknowledge") && task.reviewRunId
        ? t(($) => $.schedules.acknowledge, { id: task.reviewRunId })
        : "",
    ]
      .filter(Boolean)
      .join("\n");

    if (confirmation && !window.confirm(confirmation)) {
      return;
    }

    const runId = kind === "run" ? newId() : undefined;
    const finish = handle.beginWrite();

    setBusy(true);
    setActionError(undefined);
    try {
      if (runId) {
        await rpc(deviceId, "tasks.run", { taskId, runId });
        if (alive.current) {
          onRun(runId);
        }
      } else if (kind === "pause") {
        await rpc(deviceId, "tasks.pause", { taskId });
      } else if (kind === "resume") {
        await rpc(deviceId, "tasks.resume", { taskId });
      } else if (kind === "acknowledge" && task.reviewRunId) {
        await rpc(deviceId, "tasks.acknowledge", { taskId, runId: task.reviewRunId });
      } else if (kind === "delete") {
        await rpc(deviceId, "tasks.delete", { taskId, acknowledgeRunId: task.reviewRunId });
        if (alive.current) {
          onDelete();
        }
      }
    } catch (error) {
      setActionError(error);
      if (runId && error instanceof ApiError && error.outcome === "unknown") {
        setUncertainRun(runId);
      }
    } finally {
      setBusy(false);
      void finish();
    }
  }

  return (
    <div className="scroll-area min-h-0 flex-1 space-y-4 overflow-auto p-4">
      {!!error && (
        <div role="alert" className="break-words text-sm text-destructive">
          <ErrorNotice error={error} />
          <Button
            variant="outline"
            disabled={!online || loadingHistory}
            onClick={() => void refresh()}
          >
            <RefreshCw />
            {t(($) => $.common.retry)}
          </Button>
        </div>
      )}
      {!task && !error && (
        <p className="text-sm text-muted-foreground">
          {displayState.status === "online"
            ? t(($) => $.common.loading)
            : t(($) => $.common[displayState.text])}
        </p>
      )}
      {task && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="min-w-0 flex-1 break-words text-base font-semibold">{task.name}</h2>
            <span className="text-xs text-muted-foreground">
              {task.reviewRunId
                ? t(($) => $.schedules.reviewRequired)
                : t(($) => $.schedules[`state_${task.state}`])}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <Button
              disabled={!online || busy || !!uncertainRun || !!task.reviewRunId}
              onClick={() => void act("run")}
            >
              <Play />
              {t(($) => $.schedules.run)}
            </Button>
            <IconButton
              disabled={!online || busy}
              label={taskStateLabel(taskStateAction(task))}
              onClick={() => void act(taskStateAction(task))}
            >
              {taskStateIcon(taskStateAction(task))}
            </IconButton>
            <IconButton
              disabled={!online || busy}
              label={t(($) => $.schedules.editTask)}
              onClick={() => onEdit(task)}
            >
              <Pencil />
            </IconButton>
            <IconButton
              disabled={!online || busy}
              label={t(($) => $.common.delete)}
              onClick={() => void act("delete")}
            >
              <Trash2 />
            </IconButton>
          </div>
          {task.reviewRunId && (
            <p role="status" className="text-sm text-destructive">
              {t(($) => $.schedules.pendingReview)}{" "}
              <button
                className="break-all underline"
                onClick={() => task.reviewRunId && onRun(task.reviewRunId)}
              >
                {task.reviewRunId}
              </button>
            </p>
          )}
          {!!actionError && (
            <div role="alert" className="break-words text-sm text-destructive">
              <ErrorNotice error={actionError} />
              {!uncertainRun &&
                actionError instanceof ApiError &&
                actionError.outcome === "unknown" && (
                  <Button
                    variant="outline"
                    disabled={!online}
                    onClick={() => {
                      setActionError(undefined);
                      void refresh();
                    }}
                  >
                    {t(($) => $.schedules.queryResult)}
                  </Button>
                )}
            </div>
          )}
          {uncertainRun && (
            <div className="space-y-2 text-sm">
              <p className="break-all">
                {t(($) => $.schedules.runId)}: {uncertainRun}
              </p>
              <Button variant="outline" onClick={() => onRun(uncertainRun)}>
                {t(($) => $.schedules.queryResult)}
              </Button>
            </div>
          )}
          <div className="space-y-2 text-xs text-muted-foreground">
            <p className="break-words">
              {task.nextRunAt
                ? t(($) => $.schedules.next, {
                    time: taskTime(task.nextRunAt, i18n.resolvedLanguage),
                  })
                : t(($) => $.schedules.noNext)}
              {task.onceStatus && ` · ${t(($) => $.schedules[`once_${task.onceStatus!}`])}`}
            </p>
            <p className="break-all">
              {task.schedule.kind === "cron" ? (
                <>
                  {task.schedule.expression} · {t(($) => $.schedules.timezone)}: {task.timezone}
                </>
              ) : (
                taskTime(task.schedule.at, i18n.resolvedLanguage)
              )}
            </p>
            <p className="break-all">
              {t(($) => $.schedules.cwd)}: {task.cwd}
            </p>
            <p className="break-all">
              {t(($) => $.schedules.taskId)}: {task.id}
            </p>
          </div>
          <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-muted p-3 text-sm">
            {task.command}
          </pre>
          <section aria-label={t(($) => $.schedules.runs)}>
            <h3 className="mb-2 text-sm font-medium">{t(($) => $.schedules.runs)}</h3>
            <div className="divide-y divide-border border-y border-border">
              {runs?.items.map((run) => (
                <button
                  key={run.id}
                  className="flex min-h-12 w-full items-center gap-2 py-2 text-left hover:bg-muted"
                  onClick={() => onRun(run.id)}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm">
                      {taskTime(run.acceptedAt, i18n.resolvedLanguage)}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {t(($) => $.schedules[run.trigger])} ·{" "}
                      <span className={runStateClass(run)}>
                        {t(($) => $.schedules[`state_${run.state}`])}
                      </span>
                      {run.exitCode != null &&
                        ` · ${t(($) => $.schedules.exit, { code: run.exitCode })}`}
                      {run.reasonCode && ` · ${t(($) => $.schedules[`reason_${run.reasonCode!}`])}`}
                    </span>
                  </span>
                  <ChevronRight size={16} />
                </button>
              ))}
            </div>
            {runs?.items.length === 0 && (
              <p className="py-4 text-sm text-muted-foreground">{t(($) => $.schedules.noRuns)}</p>
            )}
            {runs && runs.items.length < runs.total && (
              <div className="space-y-1 pt-2">
                <p className="text-xs text-muted-foreground">
                  {t(($) => $.schedules.historyCount, {
                    shown: runs.items.length,
                    total: runs.total,
                  })}
                </p>
                <Button
                  variant="ghost"
                  disabled={!online || loadingHistory}
                  onClick={() => void more()}
                >
                  {t(($) => $.common.more)}
                </Button>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
