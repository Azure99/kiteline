import { newId } from "../lib/id";
import { useRead } from "../lib/use-read";
import type { DeviceDisplayState } from "./device-display-state";
import { useDeviceDisplayStates } from "./use-device-connection-status";
import { ErrorNotice } from "../components/error-notice";
import { useTranslation } from "react-i18next";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { Check, CircleCheck, Copy, FolderPlus } from "lucide-react";
import type { Device } from "@kiteline/shared/protocol";
import { api, ApiError, post } from "../lib/api";
import { useCopyFeedback } from "../lib/use-copy-feedback";
import {
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogClose,
} from "../components/ui/dialog";
import { Button } from "../components/ui/button";
import { IconButton } from "../components/icon-button";
import { AgentPlatformChoice, type AgentPlatform } from "./agent-platform";

interface Binding {
  bindingId: string;
  code: string;
  expiresAt: string;
  commands: Record<AgentPlatform, Record<"install" | "bind", string>>;
}

interface Result {
  status: "pending" | "consumed" | "expired";
  deviceId?: string;
}

const bindingPendingPollMs = 2_000;
const bindingRetryPollMs = 3_000;
const bindingRetryLimit = 3;

export function BindingDialog({
  devices,
  onDevice,
  onAddWorkspace,
  finalFocus,
}: {
  devices: Device[];
  onDevice: (id: string) => void;
  onAddWorkspace: (device: Device) => void;
  finalFocus: () => boolean | HTMLElement | null;
}): ReactElement {
  const { t, i18n } = useTranslation();
  const displayState = useDeviceDisplayStates();

  const [binding, setBinding] = useState<Binding>();
  const [result, setResult] = useState<Result>();
  const [createError, setCreateError] = useState<unknown>();
  const { copied, error: copyError, copy, reset } = useCopyFeedback();
  const [platform, setPlatform] = useState<AgentPlatform>("linux");
  const [creating, setCreating] = useState(true);
  const [pollingStopped, setPollingStopped] = useState(false);

  const device: Device | undefined = devices.find(
    (entry: Device): boolean => entry.id === result?.deviceId,
  );

  const boundDevicePresent: boolean | undefined = result?.deviceId ? !!device : undefined;

  const create = useCallback(async () => {
    failures.current = 0;
    setBinding(undefined);
    setResult(undefined);
    setCreateError(undefined);
    reset();
    setCreating(true);
    try {
      setBinding(await post<Binding>("/api/bindings", { id: newId() }));
      setResult({ status: "pending" });
    } catch (error) {
      setCreateError(error);
    } finally {
      setCreating(false);
    }
  }, [reset]);

  const started = useRef(false);

  useEffect(() => {
    if (started.current) {
      return;
    }

    started.current = true;
    void create();
  }, [create]);

  const pollTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const failures = useRef(0);

  function cancelPoll(): void {
    clearTimeout(pollTimer.current);
    pollTimer.current = undefined;
  }

  function schedulePoll(delay: number): void {
    cancelPoll();
    pollTimer.current = setTimeout(() => handle.queueRefresh(), delay);
  }

  const {
    error: readError,
    busy: polling,
    handle,
    refresh,
  } = useRead({
    enabled: !!binding,
    dependencies: [binding, boundDevicePresent],
    cancelled: cancelPoll,
    read: async ({ signal, recovered }) => {
      if (!binding) {
        throw new Error("A binding is required to read its status");
      }

      if (recovered) {
        failures.current = 0;
      }

      cancelPoll();
      try {
        return await api<Result>(`/api/bindings/${binding.bindingId}`, { signal });
      } catch (error) {
        if (signal.aborted) {
          throw error;
        }

        const temporary =
          error instanceof ApiError &&
          (error.category === "gateway" || error.category === "connection");

        if (temporary && failures.current < bindingRetryLimit) {
          failures.current++;
          schedulePoll(bindingRetryPollMs);
        } else {
          setPollingStopped(true);
        }

        throw error;
      }
    },
    receive(status) {
      failures.current = 0;
      setPollingStopped(false);
      setResult(status);
      if (status.status === "pending") {
        schedulePoll(bindingPendingPollMs);
      }
    },
  });

  const error = createError ?? readError;
  const unavailable = error instanceof ApiError && error.code === "not_found";
  const pending = result?.status === "pending" && !unavailable;
  const commands = binding?.commands[platform];
  const command = commands?.install;

  const visibleCopyError =
    copyError && (copyError.id === command || copyError.id === commands?.bind)
      ? copyError.error
      : undefined;

  const state: DeviceDisplayState | undefined = device && displayState(device);
  let statusMessage: string;

  if (unavailable) {
    statusMessage = t(($) => $.devices.bindingUnavailable);
  } else if (result?.status === "consumed") {
    statusMessage =
      device && state
        ? `${device.name} · ${t(($) => $.common[state.text])}`
        : t(($) => $.devices.registered);
  } else if (result?.status === "expired") {
    statusMessage = t(($) => $.devices.bindingExpired);
  } else {
    statusMessage = t(($) => $.devices.waitingDevice);
  }

  const hostname = window.location.hostname;

  const loopback =
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.startsWith("127.") ||
    hostname === "[::1]";

  return (
    <DialogContent finalFocus={finalFocus}>
      <DialogHeader>
        <DialogTitle>{t(($) => $.devices.bind)}</DialogTitle>
      </DialogHeader>
      <div className="space-y-4 overflow-auto p-5">
        {!binding &&
          (creating ? (
            <p role="status" className="text-sm text-muted-foreground">
              {t(($) => $.devices.generating)}
            </p>
          ) : (
            <Button onClick={create}>{t(($) => $.common.retry)}</Button>
          ))}
        {binding && (
          <>
            {pending && (
              <>
                {loopback && (
                  <p className="rounded border border-border bg-muted p-3 text-sm">
                    {t(($) => $.devices.loopbackOrigin, { origin: window.location.origin })}
                  </p>
                )}
                <AgentPlatformChoice value={platform} onChange={setPlatform} />
              </>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
              <span
                role="status"
                className={`flex items-center gap-2 text-sm ${result?.status === "consumed" ? "font-medium text-foreground" : ""}`}
              >
                {result?.status === "consumed" && (
                  <CircleCheck
                    size={18}
                    className={
                      state?.status === "online"
                        ? "shrink-0 text-primary"
                        : "shrink-0 text-muted-foreground"
                    }
                  />
                )}
                {statusMessage}
              </span>
              {pending && (
                <span className="text-xs">
                  {t(($) => $.devices.expiresAt, {
                    time: new Date(binding.expiresAt).toLocaleTimeString(i18n.resolvedLanguage),
                  })}
                </span>
              )}
            </div>
            {pending && (
              <div className="rounded border border-border">
                <div className="flex items-center justify-between border-b border-border px-3 py-1">
                  <span className="text-xs text-muted-foreground">
                    {t(($) => $.devices.projectUser)}
                  </span>
                  <IconButton
                    label={
                      copied === command
                        ? t(($) => $.devices.copiedInstall)
                        : t(($) => $.devices.copyInstall)
                    }
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={() => void copy(command!)}
                  >
                    {copied === command ? <Check /> : <Copy />}
                  </IconButton>
                </div>
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all p-3 text-xs leading-relaxed">
                  {command}
                </pre>
              </div>
            )}
            {pending && platform === "windows" && (
              <p className="text-xs text-muted-foreground">{t(($) => $.devices.windowsHint)}</p>
            )}
            {pending && (
              <details className="text-sm">
                <summary className="min-h-11 cursor-pointer py-3 text-muted-foreground">
                  {t(($) => $.devices.bindOnly)}
                </summary>
                <div className="mt-2 flex items-start gap-2">
                  <code className="min-w-0 flex-1 whitespace-pre-wrap break-all text-xs">
                    {commands!.bind}
                  </code>
                  <IconButton
                    label={
                      copied === commands!.bind
                        ? t(($) => $.devices.copiedBind)
                        : t(($) => $.devices.copyBind)
                    }
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={() => void copy(commands!.bind)}
                  >
                    {copied === commands!.bind ? <Check /> : <Copy />}
                  </IconButton>
                </div>
                <p className="mt-2 text-xs text-muted-foreground">
                  {t(($) => $.devices.bindOnlyRun)}
                </p>
              </details>
            )}
            {result?.status === "consumed" && !unavailable && state?.status === "offline" && (
              <p className="text-sm text-muted-foreground">{t(($) => $.devices.offlineHint)}</p>
            )}
          </>
        )}
        {!!(visibleCopyError || error) && (
          <div role="alert" className="text-sm text-destructive">
            {createError instanceof ApiError && createError.code === "conflict" ? (
              t(($) => $.devices.issueAgain)
            ) : (
              <ErrorNotice error={visibleCopyError || error} />
            )}
          </div>
        )}
      </div>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" />}>{t(($) => $.common.close)}</DialogClose>
        {result?.deviceId && !unavailable && (
          <Button
            variant={state?.operable ? "outline" : "default"}
            onClick={() => onDevice(result.deviceId!)}
          >
            {t(($) => $.devices.viewDevice)}
          </Button>
        )}
        {state?.operable && device && !unavailable && (
          <Button onClick={() => onAddWorkspace(device)}>
            <FolderPlus />
            {t(($) => $.devices.addWorkspace)}
          </Button>
        )}
        {(result?.status === "expired" || unavailable) && (
          <Button onClick={() => void create()} disabled={creating}>
            {t(($) => $.devices.regenerate)}
          </Button>
        )}
        {binding && pollingStopped && !polling && !unavailable && result?.status !== "expired" && (
          <Button
            onClick={() => {
              failures.current = 0;
              void refresh();
            }}
          >
            {t(($) => $.common.retry)}
          </Button>
        )}
      </DialogFooter>
    </DialogContent>
  );
}
