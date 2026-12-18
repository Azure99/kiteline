import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Session } from "@kiteline/shared/protocol";
import type { DeviceSessions } from "../src/devices/workspace-status";
import { TerminalActivations } from "../src/terminal/terminal-activation";
import { TerminalArea } from "../src/terminal/terminal-area";
import { setLanguagePreference } from "../src/i18n";

const browser = vi.hoisted(() => {
  const windowTarget = Object.assign(new EventTarget(), {
    location: new URL(
      "http://localhost/devices/device/workspaces/workspace/terminal?session=known",
    ),
  });

  vi.stubGlobal("window", windowTarget);
  vi.stubGlobal("document", { hidden: false, documentElement: { style: {} } });
  vi.stubGlobal("matchMedia", () => ({ matches: true }));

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

afterAll(() => vi.unstubAllGlobals());

const known: Session = {
  id: "known",
  workspaceId: "workspace",
  name: "Known terminal",
  createdAt: "2026-12-16T00:00:00Z",
  historyLines: 5000,
  state: "running",
  webStatus: "available",
  historyGap: false,
};

function ignore(): void {}

async function ignoreAsync(): Promise<void> {}

function terminalEntryProps(sessions: DeviceSessions): ComponentProps<typeof TerminalArea> {
  return {
    offlineNotice: null,
    memory: { terminalScreens: new Map(), browsing: new Map() },
    device: { id: "device", name: "Device", status: "online", lastSeenAt: null },
    workspace: { id: "workspace", name: "Workspace", path: "/workspace" },
    visible: true,
    onLayout: ignore,
    onActivateTerminal: ignore,
    terminalView: {
      request: undefined,
      activations: new TerminalActivations(),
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
    reports: [],
    onCliAttach: ignore,
    onSelectTerminal: ignore,
    uploadDialogOpen: false,
    deviceSessions: sessions,
    onFocusTerminal: ignore,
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
  { loaded: false, busy: true, valid: false, expected: "Checking the requested session" },
  {
    loaded: false,
    busy: false,
    valid: false,
    expected: "The requested session could not be confirmed",
  },
  { loaded: true, busy: false, valid: true, expected: "Terminal not found or already ended" },
])("an unknown route keeps the existing $expected state", ({ loaded, busy, valid, expected }) => {
  browser.location.search = "?session=unknown";

  const markup = renderToStaticMarkup(
    createElement(
      TerminalArea,
      terminalEntryProps({
        sessions: [],
        loaded,
        valid,
        usableAsCurrent: valid,
        snapshot: { valid, busy },
      }),
    ),
  );

  expect(markup).toContain(expected);
  expect(markup).not.toContain('class="terminal-member ');
});
