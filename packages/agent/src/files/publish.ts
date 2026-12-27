import { mkdir } from "node:fs/promises";
import { join, sep } from "node:path";
import { AppError, type GitWriteMethod } from "@kiteline/shared/protocol";

export interface GitWrite {
  method: GitWriteMethod;
  scope: "worktree" | "entry";
}

interface Reservation {
  path: string;
  write: GitWrite;
}

let publishing = false;
const waiting = new Set<() => void>();
const reservations = new Set<Reservation>();

export function publicationPath(path: string): string {
  // End every key at a path boundary so prefix checks include the path itself.
  if (!path.endsWith(sep)) {
    path += sep;
  }

  if (process.platform === "darwin") {
    return path.normalize("NFC").toLowerCase();
  }

  return process.platform === "win32" ? path.toLowerCase() : path;
}

// All writes protect the .git entry and its ancestors against removal or replacement.
export function reserveGitWrite(root: string, write: GitWrite): () => void {
  const path: string = publicationPath(write.scope === "worktree" ? root : join(root, ".git"));

  rejectReservedTarget(path);
  const reservation: Reservation = { path, write };

  reservations.add(reservation);

  return () => {
    reservations.delete(reservation);
  };
}

export function hasGitWrites(): boolean {
  return reservations.size > 0;
}

export function rejectReservedTarget(path: string): void {
  const target = publicationPath(path);

  for (const reservation of reservations) {
    const withinWorktree: boolean =
      reservation.write.scope === "worktree" && target.startsWith(reservation.path);

    if (withinWorktree || reservation.path.startsWith(target)) {
      throw new AppError("busy", "Git had reserved this location", {
        waitingFor: reservation.write.method,
      });
    }
  }
}

export async function publishDirectory(path: string, options?: { mode: number }): Promise<void> {
  rejectReservedTarget(path);

  await mkdir(path, options);
}

export function withPublicationLock<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      waiting.delete(start);
      reject(signal!.reason);
    };

    const start = () => {
      publishing = true;
      signal?.removeEventListener("abort", cancel);

      void Promise.resolve()
        .then(() => {
          signal?.throwIfAborted();

          return action();
        })
        .then(resolve, reject)
        .finally(() => {
          publishing = false;
          const next = waiting.values().next().value;

          if (next) {
            waiting.delete(next);
            next();
          }
        });
    };

    if (signal?.aborted) {
      return cancel();
    }

    if (publishing) {
      waiting.add(start);
      signal?.addEventListener("abort", cancel, { once: true });
    } else {
      start();
    }
  });
}
