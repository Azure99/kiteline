import { createElement, useState, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Device } from "@kiteline/shared/protocol";
import { CliDialog, type CliAttachTarget } from "../src/cli/cli-dialog";
import { setLanguagePreference } from "../src/i18n";
import type { BrowserConnectionSnapshot } from "../src/lib/browser-connection";
import type { CliSessionAvailability } from "../src/cli/remote-attach";

const connection = vi.hoisted(() => {
  const state: Pick<BrowserConnectionSnapshot, "status"> = { status: "connected" };

  return state;
});

const observation = vi.hoisted(() => {
  const value: { availability?: CliSessionAvailability } = {};

  return value;
});

vi.mock("../src/devices/use-device-connection-status", async () => {
  const { deviceDisplayState } = await import("../src/devices/device-display-state");

  return {
    useDeviceDisplayStates: () => (device: Device) => deviceDisplayState(device, connection.status),
  };
});

vi.mock("../src/components/ui/dialog", () => {
  const content = ({ children }: { children: ReactNode }): ReactNode => children;

  return {
    Dialog: content,
    DialogContent: content,
    DialogHeader: content,
    DialogTitle: content,
  };
});

vi.mock("../src/lib/use-read", () => ({
  useRead: (options: { receive(value: CliSessionAvailability): void }) => {
    const [received, setReceived] = useState(false);

    if (!received && observation.availability) {
      setReceived(true);
      options.receive(observation.availability);
    }

    return { busy: false, handle: { queueRefresh() {} } };
  },
}));

const device: Device = { id: "target-device", name: "Device", status: "online", lastSeenAt: null };

const target: CliAttachTarget = {
  deviceId: device.id,
  workspace: { id: "target-workspace", name: "Workspace", path: "/workspace" },
  session: {
    id: "target-session",
    workspaceId: "target-workspace",
    name: "Terminal",
    createdAt: "2026-12-09T00:00:00Z",
    historyLines: 100,
    state: "running",
    webStatus: "available",
    historyGap: false,
  },
};

beforeEach(() => {
  vi.stubGlobal("location", { origin: "http://localhost" });
});

afterEach(async () => {
  connection.status = "connected";
  observation.availability = undefined;
  vi.unstubAllGlobals();
  await setLanguagePreference("auto");
});

test.each([
  { availability: { status: "ended", exitCode: 7 }, message: "Ended (exit code 7)" },
  { availability: { status: "ended", exitCode: null }, message: "Ended" },
  {
    availability: { status: "missing" },
    message: "Session no longer exists; it cannot be attached.",
  },
] satisfies { availability: CliSessionAvailability; message: string }[])(
  "a read reporting $availability.status removes commands from the open CLI dialog",
  async ({ availability, message }) => {
    await setLanguagePreference("en");
    observation.availability = availability;
    const markup = dialog([device]);

    expect(markup).toContain(message);
    expect(markup).not.toContain("terminal attach");
    expect(markup).not.toContain("the session keeps running");
  },
);

function dialog(devices: Device[]): string {
  return renderToStaticMarkup(createElement(CliDialog, { devices, target, onClose() {} }));
}

test("a running session retains its attach command and detach instructions", async () => {
  await setLanguagePreference("en");
  observation.availability = { status: "running" };
  const markup = dialog([device]);

  expect(markup).toContain("terminal attach");
  expect(markup).toContain("the session keeps running");
});

test.each([
  ["en", "Online", "Offline"],
  ["zh-CN", "在线", "离线"],
] as const)(
  "the CLI dialog follows current device data in %s",
  async (language, online, offline) => {
    await setLanguagePreference(language);
    expect(dialog([device])).toContain(`Device · ${online}`);
    const current: Device = { ...device, name: "Renamed device", status: "offline" };
    const disconnected = dialog([current]);

    expect(disconnected).toContain(`Renamed device · ${offline}`);
    expect(disconnected).not.toContain(`Device · ${online}`);
    expect(dialog([{ ...current, status: "online" }])).toContain(`Renamed device · ${online}`);
  },
);

test("the CLI dialog applies connection and version status to the current device", async () => {
  await setLanguagePreference("en");
  connection.status = "disconnected";
  expect(dialog([device])).toContain("Device · Status unknown");

  const incompatible: Device = {
    ...device,
    status: "offline",
    release: { agentVersion: "old", serverVersion: "new", observedAt: "2026-12-09T00:00:00Z" },
  };

  expect(dialog([incompatible])).toContain("Device · Version mismatch");
  connection.status = "connected";
  expect(dialog([incompatible])).toContain("Device · Version mismatch");
  expect(dialog([device])).toContain("Device · Online");
});

test.each([
  ["en", "Device not found", "Continue in CLI", "Install and log in"],
  ["zh-CN", "找不到设备", "在 CLI 中接续", "安装与登录"],
] as const)(
  "a removed device leaves a visible CLI target and setup action in %s",
  async (language, missing, title, setup) => {
    await setLanguagePreference(language);
    const markup = dialog([{ ...device, id: "other-device", name: "Other device" }]);

    expect(markup).toContain(missing);
    expect(markup).toContain(title);
    expect(markup).toContain(setup);
    expect(markup).toContain("Workspace / Terminal");
    expect(markup).toContain("--device &#x27;target-device&#x27;");
    expect(markup).toContain("--workspace &#x27;target-workspace&#x27;");
    expect(markup).toContain("--session &#x27;target-session&#x27;");
    expect(markup).not.toContain("Other device");
    expect(markup).not.toContain("Device ·");
    expect(dialog([device])).toContain(`Device · ${language === "en" ? "Online" : "在线"}`);
  },
);
