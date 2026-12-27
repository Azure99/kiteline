import { afterAll, afterEach, beforeAll, expect, test, vi, type MockInstance } from "vitest";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Device, Session } from "@kiteline/shared/protocol";
import { browserConnection, type BrowserConnectionSnapshot } from "../src/lib/browser-connection";
import { AgentReleaseNotice, DeviceOfflineNotice } from "../src/devices/agent-release-notice";
import type { DeviceSessions } from "../src/devices/workspace-status";
import { Uploads } from "../src/files/uploads";
import { ComposeProvider } from "../src/terminal/compose";
import { TabDrafts } from "../src/workspace/tab-drafts";
import { TerminalArea } from "../src/terminal/terminal-area";
import { setLanguagePreference } from "../src/i18n";

const browser = vi.hoisted(() => {
  const windowTarget = Object.assign(new EventTarget(), {
    location: new URL(
      "http://localhost/devices/device/workspaces/workspace/terminal?session=known",
    ),
  });

  vi.stubGlobal("window", windowTarget);

  vi.stubGlobal("document", {
    hidden: false,
    documentElement: { style: {}, toggleAttribute() {} },
  });

  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: true }));

  return windowTarget;
});

// These browser stores have no server snapshot; the test renders their current browser values.
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useSyncExternalStore<Snapshot>(
    _subscribe: (onStoreChange: () => void) => () => void,
    snapshot: () => Snapshot,
  ): Snapshot {
    return snapshot();
  },
}));

beforeAll(async () => {
  await setLanguagePreference("en");
});

afterEach((): void => {
  vi.restoreAllMocks();
});

afterAll(() => vi.unstubAllGlobals());

const known: Session & { revision: number } = {
  revision: 1,
  id: "known",
  workspaceId: "workspace",
  name: "Known terminal",
  createdAt: "2026-12-16T00:00:00Z",
  historyLines: 5000,
  state: "running",
  webStatus: "available",
};

function ignore(): void {}

async function ignoreAsync(): Promise<void> {}

function terminalEntryProps(sessions: DeviceSessions): ComponentProps<typeof TerminalArea> {
  return {
    memory: { terminalScreens: new Map(), browsing: new Map() },
    device: { id: "device", name: "Device", status: "online", lastSeenAt: null },
    workspace: { id: "workspace", name: "Workspace", path: "/workspace" },
    visible: true,
    terminalSelection: { current: { mobile: false } },
    onLayout: ignore,
    onReportInput: ignore,
    onTerminalView: ignore,
    terminalView: {
      request: undefined,
      requestView: ignore,
      clearRequest: ignore,
      discardRequest: ignore,
    },
    focusMode: {
      active: false,
      fullscreen: false,
      canFullscreen: false,
      next: "enterFocus",
      error: undefined,
      toggle: ignore,
      exit: ignore,
      toggleFullscreen: ignoreAsync,
      dismiss: ignore,
    },
    onCliAttach: ignore,
    onSelectTerminal: ignore,
    uploadDialogOpen: false,
    deviceSessions: sessions,
  };
}

test("a new page without a requested session keeps the terminal picker", () => {
  browser.location.search = "";

  const markup = renderToStaticMarkup(
    createElement(
      TerminalArea,
      terminalEntryProps({ sessions: [known], loaded: true, valid: true, usableAsCurrent: true }),
    ),
  );

  expect(markup).toContain("Select terminal session");
  expect(markup).not.toContain('class="terminal-member ');
});

test.each([
  {
    loaded: false,
    valid: false,
    expected: "The requested session could not be confirmed",
  },
  { loaded: true, valid: true, expected: "Checking for an end result" },
])("an unlisted terminal route shows $expected before a reply", ({ loaded, valid, expected }) => {
  browser.location.search = "?session=unknown";

  const drafts = new TabDrafts();
  const target = { deviceId: "device", workspaceId: "workspace", sessionId: "unknown" };

  drafts.get(target).setText("Keep this unsent note");
  drafts.get({ ...target, sessionId: "other" }).setText("Other terminal");
  const props = terminalEntryProps({ sessions: [], loaded, valid, usableAsCurrent: valid });

  const markup = renderToStaticMarkup(
    createElement(ComposeProvider, {
      drafts,
      uploads: new Uploads(ignore),
      children: createElement(TerminalArea, props),
    }),
  );

  expect(markup).toContain("Keep this unsent note");
  expect(markup).toContain("readOnly");
  expect(markup).not.toContain("Other terminal");
  expect(markup).toContain(expected);
  expect(markup).not.toContain('class="terminal-member ');
});

test.each([
  { deviceStatus: "online", connection: "disconnected", expected: "Status unknown" },
  { deviceStatus: "offline", connection: "disconnected", expected: "Status unknown" },
  { deviceStatus: "offline", connection: "connected", expected: "Offline" },
] satisfies {
  deviceStatus: Device["status"];
  connection: BrowserConnectionSnapshot["status"];
  expected: string;
}[])(
  "the device notice and empty terminal show $expected once (device $deviceStatus, events $connection)",
  ({ deviceStatus, connection, expected }): void => {
    browser.location.search = "";

    const props: ComponentProps<typeof TerminalArea> = terminalEntryProps({
      sessions: [],
      loaded: false,
      valid: false,
      usableAsCurrent: false,
    });

    const device: Device = { ...props.device, status: deviceStatus };

    vi.spyOn(browserConnection, "snapshot").mockReturnValue({
      status: connection,
      devices: [device],
    });

    const notice: string = renderToStaticMarkup(createElement(DeviceOfflineNotice, { device }));

    const terminal: string = renderToStaticMarkup(
      createElement(TerminalArea, { ...props, device }),
    );

    for (const markup of [notice, terminal]) {
      const text: string = markup.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

      expect(text).toContain(`${device.name} · ${expected}`);
      expect(text.match(/Status unknown|Offline/g)).toEqual([expected]);

      if (connection === "disconnected") {
        expect(text).not.toContain("kiteline-agent run");
      } else {
        expect(text).toContain("kiteline-agent run");
      }
    }

    const detailBanner: string = renderToStaticMarkup(
      createElement(AgentReleaseNotice, { device }),
    );

    if (connection === "disconnected") {
      expect(detailBanner).toBe("");
    } else {
      expect(detailBanner).toContain("kiteline-agent run");
    }
  },
);

test("the offline notice stays hidden for an online device and a known version mismatch", (): void => {
  const online: Device = { id: "device", name: "Desk", status: "online", lastSeenAt: null };

  const incompatible: Device = {
    ...online,
    status: "offline",
    release: { agentVersion: "old", serverVersion: "new", observedAt: "2026-12-18T00:00:00Z" },
  };

  const snapshot: MockInstance<typeof browserConnection.snapshot> = vi.spyOn(
    browserConnection,
    "snapshot",
  );

  snapshot.mockReturnValue({ status: "connected", devices: [online] });
  expect(renderToStaticMarkup(createElement(DeviceOfflineNotice, { device: online }))).toBe("");

  snapshot.mockReturnValue({ status: "disconnected", devices: [incompatible] });

  expect(renderToStaticMarkup(createElement(DeviceOfflineNotice, { device: incompatible }))).toBe(
    "",
  );

  const upgrade: string = renderToStaticMarkup(
    createElement(AgentReleaseNotice, { device: incompatible }),
  );

  expect(upgrade).toContain("Upgrade agent");
  expect(upgrade).not.toContain("kiteline-agent run");
});
