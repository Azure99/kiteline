import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { DeviceNavigation } from "../src/devices/device-navigation";
import { SessionListError } from "../src/devices/session-list-error";
import { EndResultStatus } from "../src/terminal/end-result";
import { ApiError } from "../src/lib/api";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { DraftStore } from "../src/files/drafts";
import type { Device } from "@kiteline/shared/protocol";
import { Devices } from "../src/devices/device-views";
import { setLanguagePreference } from "../src/i18n";

interface FixtureConnection {
  status: "pending" | "connected" | "disconnected";
}

const connection = vi.hoisted(() => {
  const state: FixtureConnection = { status: "pending" };

  return state;
});

vi.mock("../src/lib/use-can-hover", () => ({ useCanHover: () => true }));
vi.mock("../src/lib/use-mobile", () => ({ useMobile: () => false }));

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

test.each(["en", "zh-CN"] as const)(
  "a rejected terminal warns about possible execution and preserves the diagnostic in %s",
  async (language: "en" | "zh-CN"): Promise<void> => {
    await setLanguagePreference(language);

    const diagnostic: string =
      "tmux configuration failed; terminal cleanup failed: Permission denied";

    const error: ApiError = new ApiError("unsupported", diagnostic, "unknown", undefined, {
      sessionId: "rejected-session",
    });

    const markup: string = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SessionListError, { error, onDismiss(): void {} }),
      ),
    );

    expect(markup).toContain(language === "en" ? "The program may have run" : "程序可能已经执行");

    expect(markup).toContain(
      language === "en" ? "verify the result before retrying" : "请先核实结果再重试",
    );

    expect(markup).toContain("unsupported");
    expect(markup).toContain(diagnostic);
    expect(markup).toContain("rejected-session");
    const visible: string = markup.replace(/<details[\s\S]*?<\/details>/g, "");

    expect(visible).toContain("rejected-session");
  },
);

test.each(["en", "zh-CN"] as const)(
  "an end result names the unconfirmed creation once in %s",
  async (language: "en" | "zh-CN"): Promise<void> => {
    await setLanguagePreference(language);
    const sessionId: string = "unconfirmed-session";
    const exitCode: number = 17;

    const error: ApiError = new ApiError(
      "cancelled",
      "Confirmation interrupted",
      "unknown",
      undefined,
      { sessionId },
    );

    const markup: string = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SessionListError, {
          error,
          onDismiss(): void {},
          creationStatus: createElement(EndResultStatus, {
            result: { reason: "ended", exitCode, explicit: false },
          }),
        }),
      ),
    );

    const visible: string = markup.replace(/<details[\s\S]*?<\/details>/g, "");

    const label: string =
      language === "en" ? "Creation request · Session ID" : "本次创建 · 会话 ID";

    expect(visible).toContain(`${label} ${sessionId}`);
    expect(visible.lastIndexOf(sessionId)).toBe(visible.indexOf(sessionId));
    expect(visible).toContain(language === "en" ? `exit code ${exitCode}` : `退出码 ${exitCode}`);
  },
);

test("a pending first device list displays loading rather than no devices", async () => {
  await setLanguagePreference("en");

  const page = () =>
    renderToStaticMarkup(
      createElement(Devices, {
        devices: [],
        loaded: false,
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
    return createElement(DeviceNavigation, {
      devices: [{ id: "d", name: "Device", status: example.status, lastSeenAt: null }],
      drafts: new DraftStore(),
      statuses: new Map(),
      rosterNavigation: { visits: [], open() {}, reports: { expand() {}, handle() {} } },
      onBind() {},
      actions: { navigate() {}, addWorkspace() {}, openAction() {}, openPort() {} },
    });
  }

  const markup = renderToStaticMarkup(
    createElement(TooltipProvider, null, createElement(Navigation)),
  );

  expect(markup).toContain(`aria-description="${example.label}"`);
});
