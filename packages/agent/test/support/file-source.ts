import { posix } from "node:path";
import type { FileSource } from "@kiteline/shared/protocol";
import type { Agent } from "../../src/agent.js";

export async function listFileSource(
  agent: Agent,
  workspaceId: string,
  path: string,
): Promise<FileSource> {
  const listing = await agent.dispatch(
    "files.list",
    { workspaceId, path: posix.dirname(path) },
    new AbortController().signal,
  );

  const selected = listing.entries.items.find((entry) => entry.path === path);

  if (!selected?.version) {
    throw new Error(`Missing version for ${path}`);
  }

  return { path, version: selected.version };
}
