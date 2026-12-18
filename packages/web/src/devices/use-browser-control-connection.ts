import type { Device } from "@kiteline/shared/protocol";
import { useEffect } from "react";
import { useServerVersion } from "../lib/release";
import { useBrowserConnection } from "./use-device-connection-status";
import { browserConnection, type BrowserConnectionSnapshot } from "../lib/browser-connection";

export function useBrowserControlConnection(
  authenticated: boolean,
  deviceId: string | undefined,
  workspaceId: string | undefined,
): { devices: Device[]; loaded: boolean; status: BrowserConnectionSnapshot["status"] } {
  const serverVersion = useServerVersion();
  const { devices, status } = useBrowserConnection();

  useEffect(() => {
    browserConnection.watch(deviceId && workspaceId ? [{ deviceId, workspaceId }] : []);
  }, [deviceId, workspaceId]);

  useEffect(() => {
    if (!authenticated) {
      return;
    }

    const probeAndSyncNotices = () => browserConnection.probeAndSyncNotices();

    document.addEventListener("visibilitychange", probeAndSyncNotices);
    window.addEventListener("pageshow", probeAndSyncNotices);
    window.addEventListener("online", browserConnection.probe);
    browserConnection.start();

    return () => {
      document.removeEventListener("visibilitychange", probeAndSyncNotices);
      window.removeEventListener("pageshow", probeAndSyncNotices);
      window.removeEventListener("online", browserConnection.probe);
      browserConnection.dispose();
    };
  }, [authenticated]);

  useEffect(() => {
    browserConnection.versionChanged();
  }, [serverVersion]);

  return {
    devices: devices ?? [],
    loaded: devices !== undefined,
    status,
  };
}
