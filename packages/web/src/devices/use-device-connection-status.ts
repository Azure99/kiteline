import { useSyncExternalStore } from "react";
import type { Device } from "@kiteline/shared/protocol";
import { browserConnection, type BrowserConnectionSnapshot } from "../lib/browser-connection";
import { deviceDisplayState, type DeviceDisplayState } from "./device-display-state";

export function useBrowserConnection(): BrowserConnectionSnapshot {
  return useSyncExternalStore(browserConnection.subscribe, browserConnection.snapshot);
}

export function useDeviceDisplayStates(): (device: Device | string) => DeviceDisplayState {
  const { status, devices } = useBrowserConnection();

  return (device) =>
    deviceDisplayState(
      typeof device === "string" ? devices?.find((entry) => entry.id === device) : device,
      status,
    );
}
