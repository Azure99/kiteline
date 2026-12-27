import type { Device } from "@kiteline/shared/protocol";
import type { RetainedTerminalScreen } from "../terminal/screens";
import { endFileNavigation, type FileSearchMemory } from "../files/file-search-state";
import type { GitBrowseState } from "../git/git";
import type { WorkspaceDiscoveryMemory } from "../git/use-repos";
import type { WorkspaceTarget } from "../lib/navigation";
import type { TerminalLayout } from "../terminal/groups";
import {
  readTerminalLayouts,
  terminalLayoutsKey,
  writeTerminalLayouts,
} from "../terminal/layout-storage";
import { hasUnfinishedComment, type ReadingPosition, type WorkPagesState } from "./pages";

export type ContentMode = "work" | "both" | "terminal";
export type TerminalPosition = "bottom" | "right" | "top" | "left";
export interface WorkspacePresentation {
  mode: ContentMode;
  mobileMode: "work" | "terminal";
  rightTool: "files" | "git";
  position: TerminalPosition;
  ratio: number;
  rightToolsOpen: boolean;
  rightToolsWidth?: number;
}

export interface WorkspaceRecord extends FileSearchMemory, WorkspaceDiscoveryMemory {
  presentation?: { state: WorkspacePresentation; path: string };
  pages?: WorkPagesState;
  reviewPositions?: Map<string, ReadingPosition>;
  terminalLayout?: TerminalLayout;
  terminalScreens: Map<string, RetainedTerminalScreen>;
  browsing: Map<string, GitBrowseState>;
}

export function workspaceKey(target: WorkspaceTarget) {
  return `${target.deviceId}:${target.workspaceId}`;
}

export class WorkspaceMemories {
  private records = new Map<string, WorkspaceRecord>();

  constructor() {
    try {
      for (const [key, terminalLayout] of readTerminalLayouts(sessionStorage)) {
        this.records.set(key, { terminalLayout, terminalScreens: new Map(), browsing: new Map() });
      }
    } catch {
      // Unreadable saved layouts use the workspace defaults.
    }
  }

  get(target: WorkspaceTarget) {
    return this.records.get(workspaceKey(target));
  }

  forTarget(target: WorkspaceTarget): WorkspaceRecord {
    const key = workspaceKey(target);
    let record = this.records.get(key);

    if (!record) {
      record = { terminalScreens: new Map(), browsing: new Map() };
      this.records.set(key, record);
    }

    return record;
  }

  saveTerminalLayout = (record: WorkspaceRecord, layout: TerminalLayout) => {
    record.terminalLayout = layout;
    try {
      const layouts: [string, TerminalLayout][] = [];

      for (const [key, record] of this.records) {
        if (record.terminalLayout !== undefined) {
          layouts.push([key, record.terminalLayout]);
        }
      }

      writeTerminalLayouts(sessionStorage, layouts);
    } catch {
      // The in-memory layout remains available.
    }
  };

  observeDevices(devices: Device[]): void {
    for (const [key, record] of this.records) {
      const device = devices.find((entry) => key.startsWith(`${entry.id}:`));

      if (device) {
        if (!device.snapshot) {
          continue;
        }

        const present = device.snapshot.workspaces.some(
          (workspace) => workspaceKey({ deviceId: device.id, workspaceId: workspace.id }) === key,
        );

        if (present) {
          continue;
        }
      }

      for (const { screens } of record.terminalScreens.values()) {
        screens.dispose();
      }

      record.terminalScreens.clear();
    }
  }

  hasUnfinishedComments(): boolean {
    for (const { pages } of this.records.values()) {
      if (pages?.items.some(hasUnfinishedComment)) {
        return true;
      }
    }

    return false;
  }

  clear(): void {
    for (const record of this.records.values()) {
      endFileNavigation(record);
      for (const { screens } of record.terminalScreens.values()) {
        screens.dispose();
      }

      record.terminalScreens.clear();
    }

    this.records.clear();
    try {
      sessionStorage.removeItem(terminalLayoutsKey);
    } catch {
      // Storage failure does not prevent signing out.
    }
  }
}
