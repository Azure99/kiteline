import type { Shortcut, Workspace } from "../../protocol/index.js";
import type { CommandPlan, DeviceSelection } from "./options.js";
import {
  shortcutLines,
  targetLines,
  workspaceLines,
  writeResult,
  type TargetDevice,
} from "./output.js";

export type MetadataPlan = Extract<
  CommandPlan,
  { command: "targets" | "workspace list" | "shortcuts list" }
>;

export interface MetadataCommandAccess {
  targets(): Promise<{ devices: TargetDevice[] }>;
  workspaces(selection: DeviceSelection): Promise<{
    workspaces: Workspace[];
    workspaceSource?: "device_snapshot";
  }>;
  shortcuts(selection: DeviceSelection): Promise<{ shortcuts: Shortcut[] }>;
}

export async function executeMetadataCommand(
  plan: MetadataPlan,
  access: MetadataCommandAccess,
): Promise<void> {
  switch (plan.command) {
    case "targets": {
      const reply = await access.targets();

      return writeResult(reply, targetLines(reply.devices), plan);
    }

    case "workspace list": {
      const reply = await access.workspaces(plan.target);

      return writeResult(reply, workspaceLines(reply.workspaces), plan);
    }

    case "shortcuts list": {
      const reply = await access.shortcuts(plan.target);

      return writeResult(reply, shortcutLines(reply.shortcuts), plan);
    }
  }
}
