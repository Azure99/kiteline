import { useEffect } from "react";
import type { WorkspaceTarget } from "./navigation";
import { browserConnection } from "./browser-connection";
import { watchWorkspaceChanges } from "./workspace-refresh";
import type { ReadHandle } from "./read-controller";

export function useWorkspaceChanges({
  deviceId,
  workspaceId,
  repoId,
  path,
  active,
  handle,
}: WorkspaceTarget & {
  repoId?: string;
  path?: string;
  active: boolean;
  handle: Pick<ReadHandle, "queueRefresh">;
}): void {
  useEffect(() => {
    if (!active) {
      return;
    }

    if (repoId !== undefined) {
      return browserConnection.watch({ deviceId, workspaceId, repoId, path });
    }

    if (path !== undefined) {
      return browserConnection.watch({ deviceId, workspaceId, path });
    }
  }, [deviceId, workspaceId, repoId, path, active]);

  // Browsing into another folder must not discard pending or periodic tree refreshes.
  useEffect(() => {
    if (!active) {
      return;
    }

    return watchWorkspaceChanges({
      deviceId,
      workspaceId,
      invalidate: handle.queueRefresh,
    });
  }, [deviceId, workspaceId, active, handle]);
}
