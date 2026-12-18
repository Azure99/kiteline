import { useEffect, useState } from "react";
import { watchWorkspaceChanges } from "./workspace-refresh";
import type { ReadHandle } from "./read-controller";

export function useWorkspaceChanges(
  deviceId: string,
  workspaceId: string,
  active: boolean,
  handle: Pick<ReadHandle, "queueRefresh">,
): void {
  useEffect(() => {
    if (!active) {
      return;
    }

    return watchWorkspaceChanges({ deviceId, workspaceId, invalidate: handle.queueRefresh });
  }, [deviceId, workspaceId, active, handle]);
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
      ) {
        setReason(value.status === "degraded" ? (value.reason ?? "") : undefined);
      }
    };

    window.addEventListener("kiteline:event", event);

    return () => window.removeEventListener("kiteline:event", event);
  }, [deviceId, workspaceId]);

  return reason;
}
