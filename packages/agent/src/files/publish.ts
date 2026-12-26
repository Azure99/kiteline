import { mkdir } from "node:fs/promises";
import { join, sep } from "node:path";
import { AppError } from "@kiteline/shared/protocol";

type Reservation = { targets: string[] } | { worktree: string };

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

// Reserve while checking the paths, then let Git run without holding the publication lock.
export function reservePublicationTargets(root: string, paths: string[] | "worktree"): () => void {
  const reservation: Reservation =
    paths === "worktree"
      ? { worktree: publicationPath(root) }
      : { targets: paths.map((path) => publicationPath(join(root, path))) };

  reservations.add(reservation);

  return () => {
    reservations.delete(reservation);
  };
}

export function rejectReservedTarget(path: string): void {
  const target = publicationPath(path);

  for (const reservation of reservations) {
    // Moving a directory can bring in new files or change the path of an active worktree.
    const blocked =
      "worktree" in reservation
        ? target.startsWith(reservation.worktree) || reservation.worktree.startsWith(target)
        : reservation.targets.some((reserved) => reserved.startsWith(target));

    if (blocked) {
      throw new AppError("busy", "Another operation is using this location");
    }
  }
}

export function publishDirectory(path: string, options?: { mode: number }): Promise<void> {
  rejectReservedTarget(path);

  return mkdir(path, options);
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
