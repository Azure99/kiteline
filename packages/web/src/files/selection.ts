import type { Entry, FileListing } from "@kiteline/shared/protocol";
import { childPath } from "./paths";

export function reconcileFileSelection(selected: Map<string, Entry>, listing: FileListing) {
  if (!selected.size) {
    return selected;
  }

  const complete = !listing.entries.truncated;
  const children = new Map(listing.entries.items.map((entry) => [entry.path, entry]));
  let next = selected;

  for (const [path, entry] of selected) {
    const current = children.get(path);

    if (current) {
      if (current !== entry) {
        if (next === selected) {
          next = new Map(selected);
        }

        next.set(path, current);
      }

      continue;
    }

    const relative =
      listing.path === "."
        ? path
        : path.startsWith(listing.path + "/")
          ? path.slice(listing.path.length + 1)
          : undefined;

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
