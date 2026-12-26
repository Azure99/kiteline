import { AppError, type FileProgress, type Repo } from "@kiteline/shared/protocol";
import { reservePublicationTargets, withPublicationLock } from "../files/publish.js";
import type { Repositories } from "./repos.js";

export class GitWriteQueue {
  private tails = new Map<string, Promise<void>>();
  constructor(private repos: Repositories) {}

  async run<T>(
    workspaceId: string,
    repoId: string,
    signal: AbortSignal,
    operation: (repo: Repo) => Promise<T>,
    options: {
      progress?: (value: FileProgress) => void;
      reserveWorktree?: boolean;
    } = {},
  ): Promise<T> {
    const repo: Repo | undefined = this.repos.findDiscovered(repoId);

    if (!repo) {
      throw new AppError("not_found", "Repository is unavailable; discover it again");
    }

    const key = repo.commonDir;
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;

    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    const tail = previous.then(() => held);

    this.tails.set(key, tail);
    options.progress?.({ phase: "queued" });
    let abort!: () => void;

    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) {
        abort();
      }
    });

    let releaseReservation: (() => void) | undefined;

    try {
      await Promise.race([previous, cancelled]);

      // A pending rename can replace the repository at this path before we acquire the lock.
      releaseReservation = await withPublicationLock(
        async () =>
          reservePublicationTargets(repo.rootPath, options.reserveWorktree ? "worktree" : [".git"]),
        signal,
      );

      const current = await this.repos.verifyAndRemember(workspaceId, repo, signal);

      signal.throwIfAborted();
      options.progress?.({ phase: "running" });

      return await operation(current);
    } finally {
      releaseReservation?.();
      signal.removeEventListener("abort", abort);
      release();

      void tail.then(() => {
        if (this.tails.get(key) === tail) {
          this.tails.delete(key);
        }
      });
    }
  }
}
