import type { Device } from "@kiteline/shared/protocol";
import type { BrowserConnectionSnapshot } from "../lib/browser-connection";
import { agentVersionMismatch } from "../lib/release";

export interface DeviceDisplayState {
  status: "online" | "offline" | "unknown" | "versionMismatch";
  text: "online" | "offline" | "connectionUnknown" | "versionMismatch";
  operable: boolean;
}

export function deviceDisplayState(
  device: Device | undefined,
  connection: BrowserConnectionSnapshot["status"],
): DeviceDisplayState {
  const operable = device?.status === "online";

  if (device && agentVersionMismatch(device)) {
    return { status: "versionMismatch", text: "versionMismatch", operable };
  }

  if (!device || connection === "disconnected") {
    return { status: "unknown", text: "connectionUnknown", operable };
  }

  return { status: device.status, text: device.status, operable };
}
