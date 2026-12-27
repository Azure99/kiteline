import { deviceSessions } from "./workspace-status";
import type { Device } from "@kiteline/shared/protocol";
import { useEffect } from "react";
import { useServerVersion } from "../lib/release";
import { useBrowserConnection } from "./use-device-connection-status";
import { browserConnection, type BrowserConnectionSnapshot } from "../lib/browser-connection";

export function useBrowserControlConnection(authenticated: boolean): {
  sessions: ReturnType<typeof deviceSessions>;
  devices: Device[];
  loaded: boolean;
  status: BrowserConnectionSnapshot["status"];
} {
  const serverVersion = useServerVersion();
  const connection = useBrowserConnection();
  const { devices, status } = connection;

  useEffect(() => {
    if (!authenticated) {
      return;
    }

    const refreshWatchesAndProbe = () => browserConnection.refreshWatchesAndProbe();

    document.addEventListener("visibilitychange", refreshWatchesAndProbe);
    window.addEventListener("pageshow", refreshWatchesAndProbe);
    window.addEventListener("online", browserConnection.probe);
    browserConnection.start();

    return () => {
      document.removeEventListener("visibilitychange", refreshWatchesAndProbe);
      window.removeEventListener("pageshow", refreshWatchesAndProbe);
      window.removeEventListener("online", browserConnection.probe);
      browserConnection.dispose();
    };
  }, [authenticated]);

  useEffect(() => {
    browserConnection.versionChanged();
  }, [serverVersion]);

  return {
    sessions: deviceSessions(connection),
    devices: devices ?? [],
    loaded: devices !== undefined,
    status,
  };
}
