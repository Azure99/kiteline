import type { Entry, FileListing, FileSource } from "@kiteline/shared/protocol";
import { childPath, isWithin } from "./paths";

export type SelectedEntry = Entry & FileSource;

export function hasSourceVersion(entry: Entry): entry is SelectedEntry {
  return !!entry.path && !!entry.version;
}

export function canDownloadEntry(entry: Entry): boolean {
  return entry.kind === "file" || entry.kind === "symlink";
}

export function topLevelSelection(selected: readonly SelectedEntry[]): SelectedEntry[] {
  const directories = selected.filter((entry) => entry.kind === "directory");

  return selected.filter(
    (entry) =>
      !directories.some(
        (parent) => parent.path !== entry.path && isWithin(entry.path, parent.path),
      ),
  );
}

export function reconcileFileSelection(
  selected: Map<string, SelectedEntry>,
  listing: FileListing,
): Map<string, SelectedEntry> {
  if (!selected.size) {
    return selected;
  }

  const complete = !listing.entries.truncated;
  const children = new Map(listing.entries.items.map((entry) => [entry.path, entry]));
  let next = selected;

  for (const [path, entry] of selected) {
    const current = children.get(path);

    if (current) {
      // Keep the chosen source version. A later write still has to match it.
      const sameFile = current.kind === "file" && entry.kind === "file";

      if (!hasSourceVersion(current) || (!sameFile && current.version !== entry.version)) {
        if (next === selected) {
          next = new Map(selected);
        }

        next.delete(path);
      }

      continue;
    }

    let relative: string | undefined;

    if (listing.path === ".") {
      relative = path;
    } else if (path.startsWith(listing.path + "/")) {
      relative = path.slice(listing.path.length + 1);
    }

    if (relative === undefined) {
      continue;
    }

    const child = children.get(childPath(listing.path, relative.split("/")[0]!));

    if (child && (child.kind === "directory" || child.kind === "symlink")) {
      continue;
    }

    if (!child && !complete) {
      continue;
    }

    if (next === selected) {
      next = new Map(selected);
    }

    next.delete(path);
  }

  return next;
}
