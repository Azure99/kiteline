import { useCallback, useEffect, useRef, useState } from "react";
import { startWorkspaceRefresh } from "./workspace-refresh";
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
    const scheduler = startWorkspaceRefresh({
      deviceId,
      workspaceId,
      run: (signal) => callback.current(signal),
    });
    manual.current = scheduler.manual;
    return () => {
      manual.current = undefined;
      scheduler.stop();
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
