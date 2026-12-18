import type { Entry, GitEntry, GitStatus, Repo } from "@kiteline/shared/protocol";
import { childPath, isWithin, parentPath } from "../files/paths";

export type FileGitStatus = "M" | "A" | "?" | "U";
export type FileGitMarker = FileGitStatus | "directory";

export interface FileGitMarkers {
  readonly files: ReadonlyMap<string, FileGitStatus>;
  readonly directories: ReadonlySet<string>;
}

function entryStatus(entry: GitEntry): FileGitStatus | undefined {
  if (entry.conflict) {
    return "U";
  }

  if (entry.worktreeStatus === "?" || entry.indexStatus === "?") {
    return "?";
  }

  if (entry.indexStatus === "A") {
    return "A";
  }

  const modified = ["M", "R", "T", "C"];

  if (modified.includes(entry.indexStatus) || modified.includes(entry.worktreeStatus)) {
    return "M";
  }

  return undefined;
}

export function projectFileGitMarkers({
  repo,
  status,
  repositories,
}: {
  repo: Repo;
  status: GitStatus;
  repositories: readonly Repo[];
}): FileGitMarkers {
  const files = new Map<string, FileGitStatus>();
  const directories = new Set<string>();

  if (status.offset !== 0 || status.nextOffset !== undefined || status.truncated) {
    return { files, directories };
  }

  const excluded = repositories
    .filter((item) => {
      if (item.id === repo.id) {
        return false;
      }

      return repo.path === "." || isWithin(item.path, repo.path);
    })
    .map((item) => item.path);

  for (const entry of status.entries) {
    if (!entry.path) {
      continue;
    }

    if (entry.types.worktree === "gitlink" || entry.submodule) {
      excluded.push(childPath(repo.path, entry.path));
    }
  }

  const priority: Record<FileGitStatus, number> = { M: 0, A: 1, "?": 2, U: 3 };

  for (const entry of status.entries) {
    if (!entry.path) {
      continue;
    }

    if (entry.types.worktree === "absent") {
      continue;
    }

    const path = childPath(repo.path, entry.path);

    if (excluded.some((directory) => isWithin(path, directory))) {
      continue;
    }

    const marker = entryStatus(entry);

    if (!marker) {
      continue;
    }

    const previous = files.get(path);

    if (!previous || priority[marker] > priority[previous]) {
      files.set(path, marker);
    }

    let directory = parentPath(path);

    while (directory !== ".") {
      directories.add(directory);
      directory = parentPath(directory);
    }
  }

  return { files, directories };
}

export function fileGitMarker({
  markers,
  entry,
  throughSymlink = false,
}: {
  markers: FileGitMarkers;
  entry: Entry;
  throughSymlink?: boolean;
}): FileGitMarker | undefined {
  if (throughSymlink || !entry.path) {
    return undefined;
  }

  if (entry.kind === "directory") {
    return markers.directories.has(entry.path) ? "directory" : undefined;
  }

  if (entry.kind !== "file" && entry.kind !== "symlink") {
    return undefined;
  }

  return markers.files.get(entry.path);
}
