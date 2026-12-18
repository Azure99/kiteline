import { readFileSync } from "node:fs";
import { setNativeWatchLimit } from "chokidar";
import { parentPort } from "node:worker_threads";
import type { Repo, Workspace, WorkspaceEvent } from "@kiteline/shared/protocol";
import { WatchRoots } from "./watch-roots.js";

export type WatchCommand =
  | { type: "set"; revision: number; workspaces: Workspace[] }
  | { type: "repo"; workspaceId: string; repo: Repo }
  | { type: "reposComplete"; workspaceId: string; repoIds: Set<string> }
  | { type: "close" };
export interface WatchMessage {
  revision: number;
  event: WorkspaceEvent;
}

const port = parentPort!;
const maximumNativeWatches = 8192;
const nativeWatchQuotaDivisor = 8;
let nativeWatchLimit = maximumNativeWatches;

try {
  const value = readFileSync("/proc/sys/fs/inotify/max_user_watches", "utf8").trim();

  if (/^\d+$/.test(value)) {
    nativeWatchLimit = Math.min(
      maximumNativeWatches,
      Math.floor(Number(value) / nativeWatchQuotaDivisor),
    );
  }
} catch {
  // Keep the fixed budget when procfs is unavailable.
}

setNativeWatchLimit(nativeWatchLimit);
let revision = 0;

const watches = new WatchRoots((event) =>
  port.postMessage({ revision, event } satisfies WatchMessage),
);

port.on("message", (message: WatchCommand) => {
  switch (message.type) {
    case "set":
      revision = message.revision;
      watches.set(message.workspaces);
      break;
    case "repo":
      watches.repo(message.workspaceId, message.repo);
      break;
    case "reposComplete":
      watches.reposComplete(message.workspaceId, message.repoIds);
      break;
    case "close":
      void watches.close().then(() => port.close());
      break;
  }
});
