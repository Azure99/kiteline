import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import type { DisplayState } from "../src/terminal/display";
import type { ScreenLine, TerminalEndedResult } from "@kiteline/shared/protocol";
import { EndResultStatus, FinalScreen, type EndResultCheck } from "../src/terminal/end-result";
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
  endResult,
  hasPreviousScreen,
}: {
  compatible?: boolean;
  state?: DisplayState;
  localError?: Error;
  endResult?: EndResultCheck;
  hasPreviousScreen?: boolean;
} = {}): string {
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(TerminalNotice, {
        deviceId: "device",
        state,
        notice: localError,
        endResult,
        hasPreviousScreen,
        compatible,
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

test.each(["en", "zh-CN"] as const)(
  "saved output shows clipping and an incomplete final screen without exposing concealed cells in %s",
  async (language: "en" | "zh-CN"): Promise<void> => {
    await setLanguagePreference(language);

    const screen: ScreenLine[] = [
      { text: "列e\u0301SECRET", wrapped: false, attrs: [{ start: 3, end: 9, invisible: true }] },
      { text: "LAST <ok>", wrapped: false, attrs: [{ start: 0, end: 4, bold: true }] },
    ];

    const screenOmitted: number = 1;

    const result: TerminalEndedResult = {
      reason: "ended",
      exitCode: 17,
      explicit: false,
      snapshotError: { code: "recording_unavailable", message: "Output did not drain" },
      snapshot: {
        position: { epoch: "session", seq: 1 },
        input: { epoch: "session", inputSeq: 0 },
        cols: 80,
        rows: screen.length + screenOmitted,
        active: "normal",
        cursor: { x: 0, y: 0, visible: false },
        synchronizedOutput: false,
        programStatus: [],
        screen,
        screenOmitted,
      },
    };

    const status: string = notice({
      state: { status: "ended", exitCode: result.exitCode },
      endResult: result,
    });

    const output: string = renderToStaticMarkup(createElement(FinalScreen, { result }));

    expect(status).toContain(language === "en" ? "exit code 17" : "退出码 17");
    expect(status).toContain(language === "en" ? "1 line omitted from the top" : "顶部已裁去 1 行");
    expect(status).toContain(language === "en" ? "missing the last output" : "可能缺少末尾输出");
    expect(status).toContain("Output did not drain");
    expect(status).toContain(language === "en" ? "Close display" : "关闭显示");
    expect(status).not.toContain(language === "en" ? "Reconnect" : "重新连接");
    expect(output).toContain(language === "en" ? "hidden text" : "隐藏内容");
    expect(output).toContain("LAST &lt;ok&gt;");
    expect(status + output).not.toContain("SECRET");
  },
);

test("a missing result, a failed lookup and a confirmed end without a screen have distinct messages", async (): Promise<void> => {
  await setLanguagePreference("zh-CN");

  const status = (result: EndResultCheck): string =>
    renderToStaticMarkup(createElement(EndResultStatus, { result }));

  expect(status({ reason: "missing" })).toContain(
    "未查到结束结果，记录可能已被清除，不能据此判断命令是否执行",
  );

  const failed: string = status({
    reason: "failed",
    error: new ApiError("offline", "Device disconnected"),
  });

  expect(failed).toContain("无法查询结束结果");
  expect(failed).toContain("Device disconnected");
  expect(failed).not.toContain("记录可能已被清除");

  const ended: string = status({ reason: "ended", exitCode: null, explicit: false });

  expect(ended).toContain("退出码未知");
  expect(ended).toContain("没有可用的终屏");
});

test.each(["en", "zh-CN"] as const)(
  "a missing attachment keeps its context until an end is confirmed in %s",
  async (language: "en" | "zh-CN"): Promise<void> => {
    await setLanguagePreference(language);

    const state: DisplayState = {
      status: "error",
      error: new ApiError("not_found", "Session missing"),
    };

    const notFound: string = language === "en" ? "The session was not found." : "未找到会话。";
    const active: string = notice({ state, endResult: { reason: "active" } });

    const failed: string = notice({
      state,
      endResult: { reason: "failed", error: new ApiError("timeout", "Lookup timed out") },
    });

    const removed: string = notice({
      state,
      endResult: { reason: "missing" },
    });

    expect(notice({ state, endResult: { reason: "checking" } })).toContain(notFound);
    expect(active).toContain(notFound);
    expect(active).toContain(language === "en" ? "still active" : "查询时会话尚未结束");
    expect(active).not.toContain(language === "en" ? "no longer exists" : "会话已不存在");
    expect(failed).toContain(notFound);
    expect(failed).toContain(language === "en" ? "Could not check" : "无法查询结束结果");
    expect(failed).toContain("Lookup timed out");
    const retry: string = language === "en" ? "Retry" : "重试";

    expect(action(active, retry)).not.toContain(' disabled=""');
    expect(action(failed, retry)).not.toContain(' disabled=""');
    expect(removed).not.toContain(retry);
    expect(removed).toContain(notFound);
    expect(removed).toContain(language === "en" ? "may have been cleared" : "记录可能已被清除");
    expect(removed).toContain(language === "en" ? "Close display" : "关闭显示");
  },
);

test.each(["en", "zh-CN"] as const)(
  "a retained display warns about missing final output in %s",
  async (language: "en" | "zh-CN"): Promise<void> => {
    await setLanguagePreference(language);
    const state: DisplayState = { status: "ended", exitCode: null };
    const endResult: EndResultCheck = { reason: "ended", exitCode: null, explicit: false };

    const warning =
      language === "en" ? "previous display may be missing" : "旧画面可能缺少末尾输出";

    expect(notice({ state, endResult, hasPreviousScreen: true })).toContain(warning);
    expect(notice({ state, endResult })).not.toContain(warning);

    expect(notice({ endResult: { reason: "missing" }, hasPreviousScreen: true })).toContain(
      warning,
    );
  },
);

test("a busy attachment keeps both recovery actions", async (): Promise<void> => {
  await setLanguagePreference("en");

  const state: DisplayState = {
    status: "error",
    error: new ApiError("busy", "Attachment refused"),
  };

  const markup: string = notice({ state });

  expect(markup).toContain("Reconnect");
  expect(markup).toContain("Retry with less history");
  expect(markup).not.toContain("Close display");
  expect(markup).not.toContain("exit code");

  const active: string = notice({ state, endResult: { reason: "active" } });

  expect(active).toContain("still active");
  expect(active).toContain("Retry with less history");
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
  { state: { status: "ended", exitCode: null }, message: "exit code unknown" },
] satisfies { state: DisplayState; message: string }[])(
  "a known session result stays visible while its device is offline",
  async ({ state, message }) => {
    await setLanguagePreference("en");
    device.status = "offline";
    expect(notice({ compatible: false, state })).toContain(message);
    expect(notice({ compatible: false, state })).not.toContain("Reconnect");
  },
);
