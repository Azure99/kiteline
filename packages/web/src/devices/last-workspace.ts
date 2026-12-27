import { useEffect, useRef } from "react";
import type { Device } from "@kiteline/shared/protocol";
import { navigate, type parseRoute, workspacePath } from "../lib/navigation";

const storageKey = "kiteline.recentWorkspaces";

export function homeDestination(saved: unknown, devices: readonly Device[]): string {
  // Keep the first entry compatible with browsers that saved several recent workspaces.
  const previous = Array.isArray(saved) ? saved[0] : undefined;

  if (
    !previous ||
    typeof previous.deviceId !== "string" ||
    typeof previous.workspaceId !== "string"
  ) {
    return "/devices";
  }

  const { deviceId, workspaceId, lastTool } = previous;

  if (lastTool !== "terminal" && lastTool !== "files" && lastTool !== "git") {
    return "/devices";
  }

  const device = devices.find((item) => item.id === deviceId);

  if (!device) {
    return "/devices";
  }

  if (
    device.status === "online" &&
    device.snapshot &&
    !device.snapshot.workspaces.some((item) => item.id === workspaceId)
  ) {
    return "/devices";
  }

  return workspacePath(deviceId, workspaceId, lastTool);
}

export function useLastWorkspace(
  route: ReturnType<typeof parseRoute>,
  devices: readonly Device[],
  ready: boolean,
): void {
  const recorded = useRef<string>(undefined);
  const { deviceId, workspaceId, tool } = route;

  useEffect(() => {
    if (!ready) {
      return;
    }

    if (window.location.pathname === "/") {
      let saved: unknown;

      try {
        saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
      } catch {
        // Browsers can disable local storage.
      }

      navigate(homeDestination(saved, devices), { replace: true, intent: "view" });

      return;
    }

    if (!deviceId || !workspaceId || !tool) {
      recorded.current = undefined;

      return;
    }

    const path = workspacePath(deviceId, workspaceId, tool);

    if (recorded.current === path) {
      return;
    }

    const device = devices.find((item) => item.id === deviceId);

    if (device?.snapshot?.workspaces.some((item) => item.id === workspaceId)) {
      recorded.current = path;
      try {
        localStorage.setItem(
          storageKey,
          JSON.stringify([{ deviceId, workspaceId, lastTool: tool }]),
        );
      } catch {
        // Navigation remains available when browser storage is unavailable.
      }
    }
  }, [ready, devices, deviceId, workspaceId, tool]);
}
