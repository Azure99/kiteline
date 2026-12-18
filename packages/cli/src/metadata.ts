import type { Device } from "@kiteline/shared/protocol";
import { ApiError } from "@kiteline/shared/protocol/client";
import {
  executeMetadataCommand,
  type DeviceSelection,
  type MetadataPlan,
  type TargetDevice,
} from "@kiteline/shared/node/cli";
import { target } from "./config.js";
import { client, remote } from "./client.js";

export async function metadata(plan: MetadataPlan, api: ReturnType<typeof client>): Promise<void> {
  async function devices(): Promise<Device[]> {
    return (await remote(api.api<{ devices: Device[] }>("/api/devices"))).devices;
  }

  async function device(selection: DeviceSelection): Promise<Device> {
    const { deviceId } = await target(selection);
    const selected = (await devices()).find((item) => item.id === deviceId);

    if (!selected) {
      throw new ApiError(
        "not_found",
        "Device is not in the authorized device list; run kiteline targets",
      );
    }

    return selected;
  }

  return executeMetadataCommand(plan, {
    targets: async () => ({
      devices: (await devices()).map(
        (item): TargetDevice => ({
          id: item.id,
          name: item.name,
          status: item.status,
          lastSeenAt: item.lastSeenAt,
          workspaceSource: "device_snapshot",
          workspaces: item.snapshot?.workspaces ?? [],
        }),
      ),
    }),
    workspaces: async (selection) => ({
      workspaces: (await device(selection)).snapshot?.workspaces ?? [],
      workspaceSource: "device_snapshot",
    }),
    shortcuts: async (selection) => ({
      shortcuts: (await device(selection)).snapshot?.shortcuts ?? [],
    }),
  });
}
