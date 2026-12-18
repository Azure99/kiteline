import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { DeviceNavigation } from "../src/devices/device-navigation";
import { useSessionListErrorPresentation } from "../src/devices/session-list-error";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { DraftStore } from "../src/files/drafts";
import type { Device } from "@kiteline/shared/protocol";
import { Home } from "../src/devices/device-views";
import { setLanguagePreference } from "../src/i18n";

interface FixtureConnection {
  status: "pending" | "connected" | "disconnected";
}

const connection = vi.hoisted(() => {
  const state: FixtureConnection = { status: "pending" };

  return state;
});

vi.mock("../src/devices/use-device-connection-status", async () => {
  const { deviceDisplayState } = await import("../src/devices/device-display-state");

  return {
    useBrowserConnection: () => connection,
    useDeviceDisplayStates: () => (device: Device) => deviceDisplayState(device, connection.status),
  };
});

vi.mock("../src/files/drafts", async (original) => ({
  ...(await original<typeof import("../src/files/drafts")>()),
  useDrafts: () => [],
}));

afterEach(async () => {
  connection.status = "pending";
  await setLanguagePreference("auto");
});

test("a pending first device list displays loading rather than no devices", async () => {
  await setLanguagePreference("en");

  const page = () =>
    renderToStaticMarkup(
      createElement(Home, {
        devices: [],
        loaded: false,
        recents: [],
        onNavigate() {},
        onBind() {},
      }),
    );

  expect(page()).toContain("Loading");
  expect(page()).not.toContain("No devices");
  connection.status = "disconnected";
  expect(page()).toContain("Connection closed");
  expect(page()).not.toContain("Loading");
});

test.each([
  { status: "online", connection: "connected", label: "Online" },
  { status: "offline", connection: "connected", label: "Offline" },
  { status: "online", connection: "disconnected", label: "Status unknown" },
] as const)("device navigation exposes $label to assistive technology", async (example) => {
  await setLanguagePreference("en");
  connection.status = example.connection;

  function Navigation(): ReactNode {
    const sessionListErrors = useSessionListErrorPresentation({});

    return createElement(DeviceNavigation, {
      devices: [{ id: "d", name: "Device", status: example.status, lastSeenAt: null }],
      drafts: new DraftStore(),
      statuses: new Map(),
      onOpenTerminal() {},
      onBind() {},
      sessionListErrors,
      actions: { navigate() {}, addWorkspace() {}, openAction() {}, openPort() {} },
    });
  }

  const markup = renderToStaticMarkup(
    createElement(TooltipProvider, null, createElement(Navigation)),
  );

  expect(markup).toContain(`aria-description="${example.label}"`);
});
