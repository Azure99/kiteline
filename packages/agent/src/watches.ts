import { watchFile, unwatchFile } from "node:fs";
import { join } from "node:path";
import { asError, type WatchTarget, type WorkspaceEvent } from "@kiteline/shared/protocol";
import { relativePath } from "./files/paths.js";
import type { Repositories } from "./git/repos.js";
import type { MetadataStore } from "./metadata.js";

export const watchIntervalMs = 800;

function gitMetadataPaths(gitDir: string): string[] {
  // A soft reset can change the staged diff without touching the index or symbolic HEAD.
  return [join(gitDir, "index"), join(gitDir, "HEAD"), join(gitDir, "logs", "HEAD")];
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

  private paths({ workspaceId, repoId, path }: WatchTarget): string[] {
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

    const paths = gitMetadataPaths(repo.gitDir);

    if (!path) {
      return paths;
    }

    const diffPath = join(repo.rootPath, relativePath(path));

    paths.push(diffPath);

    // Committing in a submodule can change a gitlink diff without touching its directory.
    const submodule = this.repos.knownAtRoot(workspaceId, diffPath);

    if (submodule?.available) {
      paths.push(...gitMetadataPaths(submodule.gitDir));
    }

    return paths;
  }

  syncSubscriptions(): void {
    const obsolete = new Map(this.subscriptions);

    for (const target of this.targets) {
      const { workspaceId } = target;

      try {
        for (const path of this.paths(target)) {
          const key = JSON.stringify([workspaceId, path]);

          obsolete.delete(key);
          if (this.subscriptions.has(key)) {
            continue;
          }

          const changed = () => this.send({ type: "workspace.changed", workspaceId });

          watchFile(path, { interval: watchIntervalMs }, changed);
          this.subscriptions.set(key, () => unwatchFile(path, changed));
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
