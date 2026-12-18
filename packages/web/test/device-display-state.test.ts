import { expect, test } from "vitest";
import type { Device } from "@kiteline/shared/protocol";
import { deviceDisplayState } from "../src/devices/device-display-state";

const online: Device = { id: "online", name: "Online", status: "online", lastSeenAt: null };
const offline: Device = { ...online, id: "offline", status: "offline" };

const incompatible: Device = {
  ...offline,
  release: { agentVersion: "old", serverVersion: "new", observedAt: "2026-12-08T00:00:00Z" },
};

test.each(["pending", "connected"] as const)("%s uses observed device statuses", (connection) => {
  expect(deviceDisplayState(online, connection)).toEqual({
    status: "online",
    text: "online",
    operable: true,
  });

  expect(deviceDisplayState(offline, connection)).toEqual({
    status: "offline",
    text: "offline",
    operable: false,
  });
});

test("disconnection replaces labels without changing availability or device data", () => {
  expect(deviceDisplayState(online, "disconnected")).toEqual({
    status: "unknown",
    text: "connectionUnknown",
    operable: true,
  });

  expect(deviceDisplayState(offline, "disconnected")).toEqual({
    status: "unknown",
    text: "connectionUnknown",
    operable: false,
  });

  expect(online.status).toBe("online");
  expect(offline.status).toBe("offline");
});

test.each(["pending", "connected", "disconnected"] as const)(
  "known version mismatch takes priority while %s",
  (connection) => {
    expect(deviceDisplayState(incompatible, connection)).toEqual({
      status: "versionMismatch",
      text: "versionMismatch",
      operable: false,
    });
  },
);
