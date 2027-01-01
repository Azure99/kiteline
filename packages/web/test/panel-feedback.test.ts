import { createElement, type ComponentProps, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import type { Device, Workspace } from "@kiteline/shared/protocol";
import type { ToolSidebar } from "../src/components/tool-layout";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { createDirectoryPages } from "../src/files/directory-pages";
import { DraftStore } from "../src/files/drafts";
import { FileBrowser } from "../src/files/file-browser";
import * as directoryReads from "../src/files/use-browser";
import { setLanguagePreference } from "../src/i18n";
import { ApiError } from "../src/lib/api";
import { browserConnection, type BrowserConnectionSnapshot } from "../src/lib/browser-connection";
import { RunDetail } from "../src/tasks/run-detail";

vi.hoisted(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
});

// Browser stores have no server snapshot. Render their current values and the visible sidebar.
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useSyncExternalStore<Snapshot>(
    _subscribe: (onStoreChange: () => void) => () => void,
    snapshot: () => Snapshot,
  ): Snapshot {
    return snapshot();
  },
}));

vi.mock("../src/files/file-search", () => ({ FileSearch: (): null => null }));

vi.mock("../src/components/tool-layout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/components/tool-layout")>()),
  ToolSidebar({ visible, children }: ComponentProps<typeof ToolSidebar>): ReactNode {
    return visible ? children : null;
  },
}));

beforeAll(async (): Promise<void> => {
  await setLanguagePreference("en");
});

afterEach((): void => {
  vi.restoreAllMocks();
});

afterAll((): void => {
  vi.unstubAllGlobals();
});

const online: Device = { id: "device", name: "Device", status: "online", lastSeenAt: null };
const offline: Device = { ...online, status: "offline" };

const incompatible: Device = {
  ...offline,
  release: { agentVersion: "old", serverVersion: "new", observedAt: "2026-12-08T00:00:00Z" },
};

test.each([
  { device: offline, connection: "connected", expected: "Offline" },
  { device: online, connection: "disconnected", expected: "Status unknown" },
  { device: incompatible, connection: "disconnected", expected: "Version mismatch" },
  { device: online, connection: "connected", expected: "No displayable" },
] satisfies {
  device: Device;
  connection: BrowserConnectionSnapshot["status"];
  expected: string;
}[])("empty stdout and stderr both show $expected", ({ device, connection, expected }): void => {
  vi.spyOn(browserConnection, "snapshot").mockReturnValue({
    status: connection,
    devices: [device],
  });

  const markup: string = renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(RunDetail, {
        deviceId: device.id,
        taskId: "task",
        runId: "run",
        online: device.status === "online",
      }),
    ),
  );

  const outputs: string[] = markup.split('role="tabpanel"').slice(1);

  expect(outputs).toEqual([expect.stringContaining(expected), expect.stringContaining(expected)]);
});

test("a directory refresh error identifies its folder outside the retained file list", (): void => {
  const workspace: Workspace = { id: "workspace", name: "Workspace", path: "/workspace" };
  const location: URL = new URL("http://localhost/devices/device/workspaces/workspace/files");

  vi.stubGlobal("window", { location });

  vi.spyOn(browserConnection, "snapshot").mockReturnValue({
    status: "connected",
    devices: [online],
  });

  const source: ReturnType<typeof createDirectoryPages> = createDirectoryPages({
    deviceId: online.id,
    workspaceId: workspace.id,
    onListed(): void {},
  });

  vi.spyOn(directoryReads, "useFileBrowser").mockReturnValue({
    source,
    forget: source.forget,
    load: source.load,
    pages: {
      ".": {
        busy: false,
        listing: {
          path: ".",
          resolvedPath: workspace.path,
          entries: {
            items: [{ kind: "file", name: "kept.txt", path: "kept.txt" }],
            truncated: false,
          },
        },
        error: new ApiError("permission_denied", "Cannot refresh the workspace"),
      },
      closed: { busy: false, error: new Error("Collapsed directory error") },
    },
  });

  const markup: string = renderToStaticMarkup(
    createElement(FileBrowser, {
      device: online,
      workspace,
      memory: { terminalScreens: new Map(), browsing: new Map() },
      store: new DraftStore(),
      browsing: true,
      contentVisible: false,
      searchActionRef: { current: null },
      revealRequest: { current: undefined },
      navigationHost: null,
      onOpenContent(): void {},
      onShowNavigationResults(): void {},
      onOpenFile(): void {},
      onUpload(): void {},
      onOperation(): void {},
      children: null,
    }),
  );

  expect(markup).toContain("kept.txt");
  expect(markup).toContain('aria-label="File list"');
  expect(markup).not.toContain("Collapsed directory error");

  const beforeList: string = markup.slice(0, markup.indexOf('aria-label="File list"'));

  expect(beforeList).toContain('role="alert"');

  const alert: string = beforeList.slice(beforeList.indexOf('role="alert"'));

  expect(alert).toContain(workspace.name);
  expect(alert.indexOf(workspace.name)).toBeLessThan(alert.indexOf("Diagnostic details"));
  expect(alert).toContain("The device user does not have permission for this operation.");
  expect(alert).toContain("Cannot refresh the workspace");
});
