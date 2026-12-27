import type { GitComparison, GitEndpoint } from "@kiteline/shared/protocol";
import { ApiError, rpc } from "../lib/api";
import type { ReadOptions } from "../lib/read-controller";
import type { GitTarget } from "./actions";

export interface ComparisonSelection {
  base?: GitEndpoint;
  tip?: GitEndpoint;
}

export function comparisonOptions({
  target,
  selection,
  enabled,
  resource,
  onChoices,
}: {
  target: GitTarget;
  selection: ComparisonSelection;
  enabled: boolean;
  resource: object;
  onChoices(comparison: GitComparison): void;
}): ReadOptions<GitComparison> {
  const { deviceId, workspaceId, repoId } = target;
  const { base, tip } = selection;

  return {
    enabled,
    dependencies: [deviceId, workspaceId, repoId, base, tip],
    resource,
    async read(io) {
      try {
        return await rpc(deviceId, "git.compare", { workspaceId, repoId, base, tip }, io.signal);
      } catch (error) {
        if (
          io.signal.aborted ||
          !(error instanceof ApiError) ||
          error.code !== "invalid_argument"
        ) {
          throw error;
        }

        // A remembered branch can disappear. Offer current choices without changing either endpoint.
        const choices = await rpc(deviceId, "git.compare", { workspaceId, repoId }, io.signal);

        io.commit(() => onChoices(choices));
        throw error;
      }
    },
    receive: onChoices,
  };
}
