import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import type { Device } from "@kiteline/shared/protocol";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { FileContent } from "../src/files/file-content";
import { DraftStore } from "../src/files/drafts";
import { setLanguagePreference } from "../src/i18n";
import { ApiError } from "../src/lib/api";
import type { BrowserConnectionSnapshot } from "../src/lib/browser-connection";

const connection = vi.hoisted(() => {
  const state: Pick<BrowserConnectionSnapshot, "status"> & { device?: Device } = {
    status: "connected",
  };

  return state;
});

const reading = vi.hoisted(() => {
  const state: { busy: boolean; error?: unknown } = { busy: false };

  return state;
});

vi.mock("../src/devices/use-device-connection-status", async () => {
  const { deviceDisplayState } = await import("../src/devices/device-display-state");

  return {
    useDeviceDisplayStates: () => (device: Device | string) =>
      deviceDisplayState(
        typeof device === "string" ? connection.device : device,
        connection.status,
      ),
  };
});

vi.mock("../src/lib/use-read", () => ({
  useRead: () => ({ ...reading, refresh: async () => {} }),
}));

afterEach(async () => {
  connection.status = "connected";
  connection.device = undefined;
  reading.busy = false;
  reading.error = undefined;
  await setLanguagePreference("auto");
});

function content(): string {
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(FileContent, {
        target: {
          deviceId: "device",
          workspaceId: "workspace",
          path: "unopened.txt",
          deviceName: "Device",
          workspaceName: "Workspace",
        },
        store: new DraftStore(),
        active: connection.device?.status === "online",
        onResolvePath() {},
      }),
    ),
  );
}

test.each([
  { status: "offline", connection: "connected", label: "Offline" },
  { status: "online", connection: "disconnected", label: "Status unknown" },
  { status: "offline", connection: "disconnected", label: "Version mismatch", mismatch: true },
] as const)("an unread file displays only $label when unavailable", async (example) => {
  await setLanguagePreference("en");
  connection.status = example.connection;

  connection.device = {
    id: "device",
    name: "Device",
    status: example.status,
    lastSeenAt: null,
  };

  if ("mismatch" in example && example.mismatch) {
    connection.device.release = {
      agentVersion: "old",
      serverVersion: "new",
      observedAt: "2026-12-10T00:00:00Z",
    };
  }

  const markup = content();

  expect(markup).toContain(example.label);
  expect(markup.match(/role="status"/g)).toHaveLength(1);
  expect(markup).not.toContain("No text open");
  expect(markup).not.toContain("<button");
});

test("an online file retains its reading status and download action", async () => {
  await setLanguagePreference("en");
  connection.device = { id: "device", name: "Device", status: "online", lastSeenAt: null };
  reading.busy = true;
  const markup = content();

  expect(markup).toContain("Reading");
  expect(markup.match(/<button[^>]*aria-label="Retry"[^>]*>/)?.[0]).toContain('disabled=""');
  expect(markup).toContain('aria-label="Download file"');
  expect(markup).not.toContain("Status unknown");
});

test("an explicit read error remains visible with the online file actions", async () => {
  await setLanguagePreference("en");
  connection.device = { id: "device", name: "Device", status: "online", lastSeenAt: null };
  reading.error = new ApiError("permission_denied", "The file cannot be read");
  const markup = content();

  expect(markup).toContain('role="alert"');
  expect(markup).toContain("The file cannot be read");
  expect(markup).toContain("No text open");
  expect(markup).toContain('aria-label="Retry"');
  expect(markup).toContain('aria-label="Download file"');
  expect(markup).not.toContain('disabled=""');
});
