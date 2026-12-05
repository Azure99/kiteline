import { useCallback, useEffect, useRef, useState } from "react";
import { limits } from "@kiteline/shared/protocol";
export function useWorkspaceRefresh(
  deviceId: string,
  workspaceId: string,
  active: boolean,
  refresh: (signal: AbortSignal) => unknown,
) {
  const callback = useRef(refresh);
  callback.current = refresh;
  const manual = useRef<() => void>(undefined);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let running = false,
      pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      if (controller.signal.aborted || document.hidden) return;
      if (running) {
        pending = true;
        return;
      }
      running = true;
      try {
        await callback.current(controller.signal);
      } finally {
        running = false;
        if (pending && !controller.signal.aborted) {
          pending = false;
          schedule();
        }
      }
    };
    const schedule = () => {
      timer ??= setTimeout(() => {
        timer = undefined;
        void run();
      }, limits.watchDebounce);
    };
    const event = (event: WindowEventMap["kiteline:event"]) => {
      const value = event.detail;
      if (
        value.type === "workspace.changed" &&
        value.deviceId === deviceId &&
        value.workspaceId === workspaceId
      )
        schedule();
    };
    const visible = () => {
      if (!document.hidden) schedule();
    };
    manual.current = () => {
      if (running) return;
      void run();
    };
    window.addEventListener("kiteline:event", event);
    window.addEventListener("kiteline:connected", schedule);
    document.addEventListener("visibilitychange", visible);
    const interval = setInterval(schedule, visibleRefreshInterval);
    void run();
    return () => {
      controller.abort();
      manual.current = undefined;
      clearTimeout(timer);
      clearInterval(interval);
      window.removeEventListener("kiteline:event", event);
      window.removeEventListener("kiteline:connected", schedule);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [deviceId, workspaceId, active]);
  return useCallback(() => manual.current?.(), []);
}

export function useWatchStatus(deviceId: string, workspaceId: string) {
  const [reason, setReason] = useState<string>();
  useEffect(() => {
    setReason(undefined);
    const event = (event: WindowEventMap["kiteline:event"]) => {
      const value = event.detail;
      if (
        value.type === "watch.status" &&
        value.deviceId === deviceId &&
        value.workspaceId === workspaceId
      )
        setReason(value.status === "degraded" ? (value.reason ?? "") : undefined);
    };
    window.addEventListener("kiteline:event", event);
    return () => window.removeEventListener("kiteline:event", event);
  }, [deviceId, workspaceId]);
  return reason;
}

const visibleRefreshInterval = 15_000;
