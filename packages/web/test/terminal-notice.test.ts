import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import type { DisplayState } from "../src/terminal/display";
import { TerminalNotice } from "../src/terminal/terminal-notice";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { ApiError } from "../src/lib/api";
import { setLanguagePreference } from "../src/i18n";

const device = vi.hoisted(() => ({ id: "device", status: "online" }));
const connection = vi.hoisted(() => ({ status: "connected" }));

vi.mock("../src/devices/use-device-connection-status", () => ({
  useBrowserConnection: () => ({ devices: [device], status: connection.status }),
}));

afterEach(async () => {
  device.status = "online";
  connection.status = "connected";
  await setLanguagePreference("auto");
});

function notice({
  compatible = true,
  state = { status: "error", error: new ApiError("offline", "connection closed") },
  localError,
}: {
  compatible?: boolean;
  state?: DisplayState;
  localError?: Error;
} = {}): string {
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(TerminalNotice, {
        deviceId: "device",
        state,
        notice: localError,
        recovering: false,
        compatible,
        onRecover: async () => {},
        onRestore() {},
        onClose() {},
        onDismiss() {},
      }),
    ),
  );
}

test("device offline feedback is shown only by the device notice", async () => {
  await setLanguagePreference("en");
  expect(notice()).toContain("Connection closed");
  expect(notice()).not.toContain("Device offline");
  device.status = "offline";
  expect(notice()).toBe("");
  expect(notice({ compatible: false })).toBe("");
});

test.each([
  { status: "error", notice: "connectionLost" },
  { status: "error", error: new ApiError("offline", "Device went away") },
] satisfies DisplayState[])(
  "local errors remain visible above a disconnected terminal",
  async (state) => {
    await setLanguagePreference("en");
    const markup = notice({ state, localError: new Error("Clipboard access failed") });

    expect(markup).toContain("Clipboard access failed");
    expect(markup).toContain("Reconnect");
    expect(markup).not.toContain("Device offline");
    expect(markup).not.toContain("Connection closed");
  },
);

function action(markup: string, label: string): string {
  const button = [...markup.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].find(([text]) =>
    text.includes(label),
  );

  if (!button) {
    throw new Error(`No ${label} action was rendered`);
  }

  return button[0];
}

test("recovery actions follow raw device availability and compatibility", async () => {
  await setLanguagePreference("en");
  const state: DisplayState = { status: "error", error: new ApiError("timeout", "Restore failed") };

  expect(action(notice({ state }), "Reconnect")).not.toContain(' disabled=""');
  expect(action(notice({ state }), "Retry with less history")).not.toContain(' disabled=""');
  connection.status = "disconnected";
  expect(action(notice({ state }), "Reconnect")).not.toContain(' disabled=""');
  expect(action(notice({ state }), "Retry with less history")).not.toContain(' disabled=""');
  device.status = "offline";
  expect(notice({ state })).not.toContain("Reconnect");
  expect(notice({ state })).not.toContain("Retry with less history");
  device.status = "online";
  expect(action(notice({ compatible: false, state }), "Reconnect")).toContain(' disabled=""');

  expect(action(notice({ compatible: false, state }), "Retry with less history")).toContain(
    ' disabled=""',
  );
});

test("an incompatible server shows disconnected even while the old channel is ready", async () => {
  await setLanguagePreference("en");
  const state: DisplayState = { status: "ready" };

  expect(notice({ state })).toBe("");
  const disconnected = notice({ compatible: false, state });

  expect(disconnected).toContain("Connection closed");
  expect(disconnected).not.toContain('aria-label="Dismiss"');

  expect(
    notice({ compatible: false, state, localError: new Error("Clipboard access failed") }),
  ).toContain("Clipboard access failed");
});

test.each([
  { state: { status: "ended", exitCode: 7 }, message: "Ended (exit code 7)" },
  { state: { status: "ended", missing: true }, message: "The session no longer exists" },
] satisfies { state: DisplayState; message: string }[])(
  "a known session result stays visible while its device is offline",
  async ({ state, message }) => {
    await setLanguagePreference("en");
    device.status = "offline";
    expect(notice({ compatible: false, state })).toContain(message);
    expect(notice({ compatible: false, state })).not.toContain("Reconnect");
  },
);
