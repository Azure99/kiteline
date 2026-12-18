import { useRead } from "../lib/use-read";
import { useDeviceDisplayStates } from "../devices/use-device-connection-status";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { useTranslation } from "react-i18next";
import { Tabs } from "@base-ui/react/tabs";
import { Copy, RefreshCw, Square } from "lucide-react";
import { taskRunActive, type TaskRun } from "@kiteline/shared/protocol";
import { ApiError, rpc } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { Button } from "../components/ui/button";
import { IconButton } from "../components/icon-button";
import { ErrorNotice } from "../components/error-notice";
import { taskTime } from "./form";
import { mergeOutput, type StreamOutput } from "./output-text";
import { taskResource } from "./read-resource";

type Stream = "stdout" | "stderr";

export function RunDetail({
  deviceId,
  taskId,
  runId,
  online,
}: {
  deviceId: string;
  taskId: string;
  runId: string;
  online: boolean;
}): ReactElement {
  const { t, i18n } = useTranslation();
  const displayState = useDeviceDisplayStates()(deviceId);
  const [run, setRun] = useState<TaskRun>();
  const [actionError, setActionError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [stream, setStream] = useState<Stream>("stdout");
  const stderrTab = useRef<HTMLButtonElement>(null);
  const [copied, setCopied] = useState<Stream>();
  const [outputChanged, setOutputChanged] = useState(false);

  const outputs = useRef<Record<Stream, StreamOutput>>({
    stdout: { chunks: [], nextOffset: 0, carry: "" },
    stderr: { chunks: [], nextOffset: 0, carry: "" },
  });

  const [output, setOutput] = useState(outputs.current);
  const pollTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  function cancelPoll(): void {
    clearTimeout(pollTimer.current);
    pollTimer.current = undefined;
  }

  function schedulePoll(delay: number): void {
    cancelPoll();
    pollTimer.current = setTimeout(() => handle.queueRefresh(), delay);
  }

  const { error, handle, refresh } = useRead({
    enabled: online,
    resource: taskResource({ deviceId, taskId }),
    dependencies: [deviceId, taskId, runId],
    cancelled: cancelPoll,
    read: async ({ signal, commit }) => {
      cancelPoll();
      let moreOutput = false;

      try {
        const nextRun = await rpc(deviceId, "runs.get", { runId }, signal);

        if (nextRun.taskId !== taskId) {
          throw new ApiError("not_found", "Run does not belong to this task");
        }

        if (!commit(() => setRun(nextRun))) {
          return;
        }

        let complete = true;

        for (const name of ["stdout", "stderr"] as const) {
          const previous = outputs.current[name];
          const storedBytes = nextRun.output[name === "stdout" ? "stdoutBytes" : "stderrBytes"];

          const piece = await rpc(
            deviceId,
            "runs.output",
            {
              runId,
              stream: name,
              offset: storedBytes < previous.nextOffset ? 0 : previous.nextOffset,
            },
            signal,
          );

          const merged = mergeOutput(previous, piece);

          if (
            !commit(() => {
              if (merged.reset) {
                setOutputChanged(true);
              }

              if (merged.output !== previous) {
                outputs.current = { ...outputs.current, [name]: merged.output };
                setOutput(outputs.current);
              }
            })
          ) {
            return;
          }

          complete = complete && merged.final;
          moreOutput = moreOutput || (merged.hasUnreadBytes && piece.nextOffset > piece.offset);
        }

        if (taskRunActive(nextRun.state) || !complete) {
          schedulePoll(moreOutput ? 0 : outputPollMs);
        }
      } catch (cause) {
        if (signal.aborted) {
          throw cause;
        }

        if (cause instanceof ApiError && cause.code === "not_found") {
          throw cause;
        }

        schedulePoll(moreOutput ? 0 : outputPollMs);
        throw cause;
      }
    },
  });

  useEffect(() => {
    if (!copied) {
      return;
    }

    const timer = setTimeout(() => setCopied(undefined), 1800);

    return () => clearTimeout(timer);
  }, [copied]);

  async function stop(): Promise<void> {
    if (!online || busy || !window.confirm(t(($) => $.schedules.stopConfirm))) {
      return;
    }

    const finish = handle.beginWrite();

    setBusy(true);
    setActionError(undefined);
    try {
      await rpc(deviceId, "runs.stop", { runId });
    } catch (cause) {
      setActionError(cause);
    } finally {
      setBusy(false);
      void finish();
    }
  }

  async function copy() {
    try {
      await copyText(output[stream].chunks.map((chunk) => chunk.text).join(""));
      setCopied(stream);
    } catch (cause) {
      setActionError(cause);
    }
  }

  const notStarted = run?.state === "skipped" || run?.reasonCode === "start_failed";
  const missing = error instanceof ApiError && error.code === "not_found";

  return (
    <Tabs.Root
      value={stream}
      onValueChange={(value) => setStream(value as Stream)}
      className="flex min-h-0 flex-1 flex-col"
    >
      <div className="scroll-area max-h-[45%] shrink-0 space-y-2 overflow-auto border-b border-border p-4">
        {/* State and actions first: low-height layouts may show only the top of this scroll area. */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap gap-x-3 text-sm">
            {run && (
              <>
                <strong>{t(($) => $.schedules[`state_${run.state}`])}</strong>
                <span>{t(($) => $.schedules[run.trigger])}</span>
                {run.exitCode != null && (
                  <span>{t(($) => $.schedules.exit, { code: run.exitCode })}</span>
                )}
                {run.signal && <span>{t(($) => $.schedules.signal, { signal: run.signal })}</span>}
              </>
            )}
          </div>
          <IconButton
            label={t(($) => $.common.refresh)}
            disabled={!online}
            onClick={() => void refresh()}
          >
            <RefreshCw />
          </IconButton>
          {run && taskRunActive(run.state) && (
            <Button variant="outline" disabled={!online || busy} onClick={() => void stop()}>
              <Square />
              {t(($) => $.schedules.stop)}
            </Button>
          )}
        </div>
        <p className="break-all text-xs text-muted-foreground">
          {t(($) => $.schedules.runId)}: {runId}
        </p>
        {run && (
          <>
            <h2 className="break-words text-base font-semibold">{run.parameters.name}</h2>
            <div className="space-y-1 text-xs text-muted-foreground">
              <p>
                {t(($) => $.schedules.accepted)}: {taskTime(run.acceptedAt, i18n.resolvedLanguage)}
              </p>
              {run.startedAt && (
                <p>
                  {t(($) => $.schedules.started)}: {taskTime(run.startedAt, i18n.resolvedLanguage)}
                </p>
              )}
              {run.endedAt && (
                <p>
                  {t(($) => $.schedules[run.state === "unknown" ? "markedUnknown" : "ended"])}:{" "}
                  {taskTime(run.endedAt, i18n.resolvedLanguage)}
                </p>
              )}
              {run.reasonCode && <p>{t(($) => $.schedules[`reason_${run.reasonCode!}`])}</p>}
            </div>
            <details className="text-xs">
              <summary className="min-h-9 cursor-pointer py-2">
                {t(($) => $.schedules.runParameters)}
              </summary>
              <p className="break-all">{run.parameters.cwd}</p>
              <pre className="whitespace-pre-wrap break-words py-2">{run.parameters.command}</pre>
              {run.pid !== undefined && <p>PID: {run.pid}</p>}
            </details>
            {notStarted && run.reasonCode !== "start_failed" && (
              <p role="status" className="text-sm">
                {t(($) => $.schedules.commandNotStarted)}
              </p>
            )}
            {run.output.truncated && (
              <p role="status" className="text-sm text-destructive">
                {t(($) => $.schedules.truncated)}
              </p>
            )}
            {run.output.error && (
              <p role="status" className="text-sm text-destructive">
                {t(($) => $.schedules.outputError)}
              </p>
            )}
            {(run.diagnostic || run.output.error) && (
              <pre className="whitespace-pre-wrap break-words text-xs text-destructive">
                {[run.diagnostic, run.output.error].filter(Boolean).join("\n")}
              </pre>
            )}
          </>
        )}
        {!!(error || actionError) && (
          <div role="alert" className="break-words text-sm text-destructive">
            {missing && <p>{t(($) => $.schedules.missingRun)}</p>}
            <ErrorNotice error={actionError ?? error} />
          </div>
        )}
        {outputChanged && (
          <p role="status" className="text-sm text-muted-foreground">
            {t(($) => $.schedules.outputChanged)}
          </p>
        )}
        {!run && !error && (
          <p className="text-sm text-muted-foreground">
            {displayState.status === "online"
              ? t(($) => $.common.loading)
              : t(($) => $.common[displayState.text])}
          </p>
        )}
      </div>
      {!notStarted && (
        <>
          <div className="flex shrink-0 items-center gap-1 border-b border-border px-3">
            <Tabs.List className="flex gap-1" aria-label={t(($) => $.schedules.runs)}>
              {(["stdout", "stderr"] as const).map((name) => (
                <Tabs.Tab
                  key={name}
                  ref={name === "stderr" ? stderrTab : undefined}
                  value={name}
                  render={<Button variant={stream === name ? "outline" : "ghost"} />}
                >
                  <span className="flex flex-col items-start">
                    <span>{name}</span>
                    {run && (
                      <span className="text-xs font-normal text-muted-foreground">
                        {t(($) => $.schedules.retainedOutputBytes, {
                          bytes: run.output[name === "stdout" ? "stdoutBytes" : "stderrBytes"],
                        })}
                      </span>
                    )}
                  </span>
                </Tabs.Tab>
              ))}
            </Tabs.List>
            <span className="flex-1" />
            <span role="status" className="text-xs text-muted-foreground">
              {copied === stream ? t(($) => $.common.copied) : ""}
            </span>
            <IconButton
              label={t(($) => $.common.copy)}
              disabled={!output[stream].chunks.length}
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => void copy()}
            >
              <Copy />
            </IconButton>
          </div>
          {(["stdout", "stderr"] as const).map((name) => (
            <Tabs.Panel
              key={name}
              value={name}
              keepMounted
              tabIndex={-1}
              className={stream === name ? "flex min-h-0 flex-1 flex-col" : "hidden"}
            >
              <OutputText
                hidden={stream !== name}
                chunks={output[name].chunks}
                truncated={run?.output.truncated === true && !run.output.error}
                empty={
                  <>
                    {t(($) => $.schedules.noOutput, { stream: name })}
                    {name === "stdout" && output.stderr.chunks.length > 0 && (
                      <>
                        <br />
                        <Button
                          variant="outline"
                          className="mt-3 font-sans"
                          onClick={() => {
                            setStream("stderr");
                            stderrTab.current?.focus();
                          }}
                        >
                          {t(($) => $.schedules.viewStderr)}
                        </Button>
                      </>
                    )}
                  </>
                }
              />
            </Tabs.Panel>
          ))}
        </>
      )}
    </Tabs.Root>
  );
}

function OutputText({
  chunks,
  hidden,
  empty,
  truncated,
}: {
  chunks: StreamOutput["chunks"];
  hidden: boolean;
  empty: ReactNode;
  truncated: boolean;
}) {
  const { t } = useTranslation();
  const element = useRef<HTMLPreElement>(null);
  const [following, setFollowing] = useState(true);

  useLayoutEffect(() => {
    if (!hidden && following && window.getSelection()?.isCollapsed !== false && element.current) {
      element.current.scrollTop = element.current.scrollHeight;
    }
  }, [chunks, hidden, following, truncated]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <pre
        ref={element}
        hidden={hidden}
        tabIndex={0}
        className="scroll-area min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words p-4 font-mono text-sm"
        onScroll={(e) => {
          const el = e.currentTarget;
          const next = el.scrollHeight - el.scrollTop - el.clientHeight < 24;

          if (next !== following) {
            setFollowing(next);
          }
        }}
      >
        {chunks.length ? (
          chunks.map((chunk) => <span key={chunk.offset}>{chunk.text}</span>)
        ) : (
          <span className="text-muted-foreground">{empty}</span>
        )}
        {truncated && (
          <span className="block pt-4 font-sans text-xs text-muted-foreground">
            {t(($) => $.schedules.truncated)}
          </span>
        )}
      </pre>
      {!following && (
        <Button
          variant="outline"
          className="absolute right-4 bottom-3 shadow"
          onClick={() => {
            setFollowing(true);
            if (element.current) {
              element.current.scrollTop = element.current.scrollHeight;
            }
          }}
        >
          {t(($) => $.schedules.followLatest)}
        </Button>
      )}
    </div>
  );
}

const outputPollMs = 2000;
