import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import type { Device, Workspace } from "@kiteline/shared/protocol";
import { GitTool } from "../src/git/git";
import { GitActions } from "../src/git/actions";
import { TabDrafts } from "../src/workspace/tab-drafts";
import { DraftStore } from "../src/files/drafts";
import { WorkspaceMemories } from "../src/workspace/memory";
import { WorkspaceGitState } from "../src/git/use-repos";
import { ReadController } from "../src/lib/read-controller";
import { setLanguagePreference } from "../src/i18n";
import type { BrowserConnectionSnapshot } from "../src/lib/browser-connection";

const connection = vi.hoisted(() => {
  const value: Pick<BrowserConnectionSnapshot, "status"> = { status: "connected" };

  return value;
});

vi.mock("../src/devices/use-device-connection-status", async () => {
  const { deviceDisplayState } = await import("../src/devices/device-display-state");

  return {
    useDeviceDisplayStates: () => (device: Device) => deviceDisplayState(device, connection.status),
  };
});

vi.mock("../src/lib/navigation", async (original) => ({
  ...(await original<typeof import("../src/lib/navigation")>()),
  useRoute: () => ({ tool: "git", query: {} }),
}));

vi.hoisted(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
});

afterEach(async () => {
  connection.status = "connected";
  await setLanguagePreference("auto");
});

test.each([
  { status: "offline", connection: "connected", label: "Offline" },
  { status: "online", connection: "disconnected", label: "Status unknown" },
  { status: "offline", connection: "disconnected", label: "Version mismatch", mismatch: true },
] as const)("a cold Git panel displays only $label when unavailable", async (example) => {
  await setLanguagePreference("en");
  connection.status = example.connection;

  const device: Device = {
    id: "device",
    name: "Device",
    status: example.status,
    lastSeenAt: null,
  };

  if ("mismatch" in example && example.mismatch) {
    device.release = {
      agentVersion: "old",
      serverVersion: "new",
      observedAt: "2026-12-10T00:00:00Z",
    };
  }

  const workspace: Workspace = { id: "workspace", name: "Workspace", path: "/workspace" };
  const controller = new ReadController({ visible: () => false, subscribe: () => () => {} });

  const git = new WorkspaceGitState(device.id, workspace.id, {
    controller,
    resourceFor: () => ({}),
  });

  const repositories: ComponentProps<typeof GitTool>["repositories"] = {
    repos: [],
    scan: { repos: [], complete: false, issues: [] },
    busy: false,
    error: new Error("Previous discovery failed"),
    discover: async () => {},
    scanComplete: false,
    defaultRepoId: undefined,
    markerStatus: undefined,
    read: git,
  };

  const memories = new WorkspaceMemories();

  const markup = renderToStaticMarkup(
    createElement(GitTool, {
      memory: memories.forTarget({ deviceId: device.id, workspaceId: workspace.id }),
      device,
      workspace,
      selected: true,
      visible: true,
      store: new DraftStore(),
      actions: new GitActions(new TabDrafts()),
      saved: new Map(),
      repositories,
      programStatuses: new Map(),
      onDiff() {},
      onOpenContent() {},
      onLocate(): void {},
      onTerminal() {},
      onOpenWorkspace() {},
    }),
  );

  git.dispose();
  expect(markup).toContain(example.label);
  expect(markup.match(/role="status"/g)).toHaveLength(1);
  expect(markup).not.toContain("Repository scan incomplete");
  expect(markup).not.toContain("Discover repositories again");
  expect(markup).not.toContain("Previous discovery failed");
  expect(markup).not.toContain("<button");
});
