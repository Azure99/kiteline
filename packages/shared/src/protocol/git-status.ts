import type { GitEntry } from "./index.js";

export function isUntracked(entry: GitEntry) {
  return entry.indexStatus === "?";
}

export type GitChangeSide = "staged" | "worktree" | "conflict";

export function isGitChangeOnSide(entry: GitEntry, side: GitChangeSide): boolean {
  if (side === "conflict") {
    return entry.conflict;
  }

  if (entry.conflict) {
    return false;
  }

  if (side === "staged") {
    return entry.indexStatus !== "." && !isUntracked(entry);
  }

  return entry.worktreeStatus !== ".";
}

export function indexRenameSource(entry: GitEntry) {
  return entry.indexStatus === "R" && entry.oldPath ? entry.oldPath : undefined;
}
