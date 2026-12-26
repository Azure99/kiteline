import { watchFile, unwatchFile } from "node:fs";
import { join } from "node:path";
import {
  asError,
  type Repo,
  type WatchTarget,
  type WorkspaceEvent,
} from "@kiteline/shared/protocol";
import { relativePath } from "./files/paths.js";
import { readSymbolicRef } from "./git/observe.js";
import type { Repositories } from "./git/repos.js";
import type { MetadataStore } from "./metadata.js";

export const watchIntervalMs = 800;

function watchPath(path: string, changed: () => void): () => void {
  watchFile(path, { interval: watchIntervalMs }, changed);

  return () => unwatchFile(path, changed);
}

function watchRepository(repo: Repo, changed: () => void): () => void {
  let lookup: AbortController | undefined;
  let stopBranch: (() => void) | undefined;

  // With reflogs disabled, a soft reset can change just the current branch ref.
  async function followHead(): Promise<void> {
    lookup?.abort();
    stopBranch?.();
    stopBranch = undefined;
    lookup = new AbortController();
    const { signal } = lookup;

    try {
      const ref = await readSymbolicRef(repo.rootPath, signal);

      if (!signal.aborted && ref?.startsWith("refs/heads/")) {
        stopBranch = watchPath(join(repo.commonDir, ref), changed);
      }
    } catch (error) {
      if (!signal.aborted) {
        console.error("Workspace HEAD watch:", asError(error).message);
      }
    }
  }

  const stopIndex = watchPath(join(repo.gitDir, "index"), changed);

  const stopHead = watchPath(join(repo.gitDir, "HEAD"), () => {
    void followHead();
    changed();
  });

  void followHead();

  return () => {
    lookup?.abort();
    stopBranch?.();
    stopHead();
    stopIndex();
  };
}

export class WorkspaceWatches {
  private targets: WatchTarget[] = [];
  private subscriptions = new Map<string, () => void>();

  constructor(
    private metadata: MetadataStore,
    private repos: Repositories,
    private send: (event: WorkspaceEvent) => void,
  ) {}

  set(targets: WatchTarget[]): void {
    this.targets = targets;
    this.syncSubscriptions();
  }

  private resolveTargets({ workspaceId, repoId, path }: WatchTarget): (string | Repo)[] {
    const workspace = this.metadata.value.workspaces.find((item) => item.id === workspaceId);

    if (!workspace) {
      return [];
    }

    if (repoId === undefined) {
      return [join(workspace.path, relativePath(path))];
    }

    const repo = this.repos.knownForWorkspace(workspaceId, repoId);

    if (!repo?.available) {
      return [];
    }

    const paths: (string | Repo)[] = [repo];

    if (!path) {
      return paths;
    }

    const diffPath = join(repo.rootPath, relativePath(path));

    paths.push(diffPath);

    // Committing in a submodule can change a gitlink diff without touching its directory.
    const submodule = this.repos.knownAtRoot(workspaceId, diffPath);

    if (submodule?.available) {
      paths.push(submodule);
    }

    return paths;
  }

  syncSubscriptions(): void {
    const obsolete = new Map(this.subscriptions);

    for (const target of this.targets) {
      const { workspaceId } = target;

      try {
        for (const item of this.resolveTargets(target)) {
          const key = JSON.stringify([workspaceId, typeof item === "string" ? item : item.id]);

          obsolete.delete(key);
          if (this.subscriptions.has(key)) {
            continue;
          }

          const changed = (): void => this.send({ type: "workspace.changed", workspaceId });

          const stop =
            typeof item === "string" ? watchPath(item, changed) : watchRepository(item, changed);

          this.subscriptions.set(key, stop);
        }
      } catch (error) {
        console.error("Workspace watch:", asError(error).message);
      }
    }

    for (const [key, stop] of obsolete) {
      stop();
      this.subscriptions.delete(key);
    }
  }

  notifyWritten(workspaceId: string): void {
    this.send({ type: "workspace.changed", workspaceId });
  }

  close(): void {
    this.set([]);
  }
}
