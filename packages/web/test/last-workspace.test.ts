import { expect, test } from "vitest";
import type { Device } from "@kiteline/shared/protocol";
import { homeDestination } from "../src/devices/last-workspace";

const saved = [
  { deviceId: "host", workspaceId: "store", lastTool: "git" },
  { deviceId: "host", workspaceId: "api", lastTool: "files" },
];

const host: Device = {
  id: "host",
  name: "Laptop",
  status: "online",
  lastSeenAt: null,
  snapshot: {
    schemaVersion: 1,
    revision: 1,
    workspaces: [{ id: "api", name: "API", path: "/api" }],
    shortcuts: [],
    settings: { historyLines: 5000 },
  },
};

test("home keeps the latest workspace and tool while the device is offline or checking in", () => {
  const destination = "/devices/host/workspaces/store/git";

  expect(homeDestination(saved, [{ ...host, status: "offline" }])).toBe(destination);
  expect(homeDestination(saved, [{ ...host, snapshot: undefined }])).toBe(destination);
  expect(homeDestination(saved.slice(1), [host])).toBe("/devices/host/workspaces/api/files");
});

test("home opens devices when the last target is gone, even if an earlier one remains", () => {
  expect(homeDestination(saved, [host])).toBe("/devices");
  expect(homeDestination(saved, [])).toBe("/devices");
  expect(homeDestination(undefined, [host])).toBe("/devices");
});
