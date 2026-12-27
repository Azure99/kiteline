import { AppError, type FileProgress, type Repo } from "@kiteline/shared/protocol";
import {
  type GitWrite,
  publicationPath,
  reserveGitWrite,
  withPublicationLock,
} from "../files/publish.js";
import type { Repositories } from "./repos.js";

export interface GitWriteRequest extends GitWrite {
  workspaceId: string;
  repoId: string;
  admission: AbortSignal;
  progress?: (value: FileProgress) => void;
}

interface QueuedWrite extends GitWriteRequest {
  start: () => void;
}

function notifyWaiting(queue: Set<QueuedWrite>, head: QueuedWrite): void {
  for (const request of queue) {
    if (request !== head) {
      request.progress?.({ phase: "queued", waitingFor: head.method });
    }
  }
}

export class GitWriteQueue {
  private queues = new Map<string, Set<QueuedWrite>>();
  constructor(private repos: Repositories) {}

  async run<T>(request: GitWriteRequest, operation: (repo: Repo) => Promise<T>): Promise<T> {
    const { workspaceId, repoId, admission, progress } = request;
    const repo: Repo | undefined = this.repos.findDiscovered(repoId);

    if (!repo) {
      throw new AppError("not_found", "Repository is unavailable; discover it again");
    }

    admission.throwIfAborted();

    const key = publicationPath(repo.commonDir);
    const queue = this.queues.get(key) ?? new Set<QueuedWrite>();
    const [head] = queue;
    let start!: () => void;
    let cancel!: () => void;

    const turn = new Promise<void>((resolve, reject) => {
      start = resolve;
      cancel = () => reject(admission.reason);
    });

    const entry: QueuedWrite = { ...request, start };

    queue.add(entry);
    this.queues.set(key, queue);

    let releaseReservation: (() => void) | undefined;

    try {
      if (head) {
        admission.addEventListener("abort", cancel, { once: true });
        progress?.({ phase: "queued", waitingFor: head.method });
        await turn;
        admission.removeEventListener("abort", cancel);
      }

      progress?.({ phase: "queued" });

      // A pending rename can replace the repository at this path before we acquire the lock.
      releaseReservation = await withPublicationLock(
        async () => reserveGitWrite(repo.rootPath, request),
        admission,
      );

      const current = await this.repos.verifyAndRemember(workspaceId, repo, admission);

      admission.throwIfAborted();
      progress?.({ phase: "running" });

      return await operation(current);
    } finally {
      releaseReservation?.();
      const [current] = queue;

      queue.delete(entry);
      const [next] = queue;

      if (!next) {
        this.queues.delete(key);
      } else if (current === entry) {
        notifyWaiting(queue, next);
        next.start();
      }
    }
  }
}
