import {
  indexRenameSource,
  isGitChangeOnSide,
  type GitChangeSide,
  type GitEntry,
  type GitStatus,
  type HeadIdentity,
} from "@kiteline/shared/protocol";

export interface ChangeSelection {
  side: GitChangeSide;
  path: string;
  signature: string;
}

export function indexChanges(
  entries: (GitEntry & { path: string })[],
  side: GitChangeSide,
): Record<string, string> {
  const changes = new Map<string, string>();

  for (const entry of entries) {
    const { signature } = selectionOf(entry, side);

    changes.set(entry.path, signature);
    const oldPath = side === "staged" ? indexRenameSource(entry) : undefined;

    if (oldPath) {
      changes.set(oldPath, signature);
    }
  }

  return Object.fromEntries(changes);
}

export function withoutSelection(selected: ChangeSelection[], removed: ChangeSelection[]) {
  return selected.filter(
    (item) =>
      !removed.some(
        (other) =>
          item.path === other.path &&
          item.side === other.side &&
          item.signature === other.signature,
      ),
  );
}

export function selectionOf(
  entry: GitEntry & { path: string },
  side: GitChangeSide,
): ChangeSelection {
  return {
    path: entry.path,
    side,
    signature: side === "staged" ? entry.unstageToken! : entry.stageToken!,
  };
}

function sameHeadContext(a: HeadIdentity, b: HeadIdentity) {
  return a.symbolicRef === b.symbolicRef && (a.symbolicRef !== null || a.oid === b.oid);
}

export function reconcileSelection(
  selected: ChangeSelection[],
  previous: GitStatus | undefined,
  next: GitStatus,
) {
  if (!previous || previous.offset !== next.offset || !sameHeadContext(previous.head, next.head)) {
    return [];
  }

  return selected.filter((item) => {
    const entry = next.entries.find(
      (entry) => entry.path === item.path && isGitChangeOnSide(entry, item.side),
    );

    return entry?.path !== undefined && selectionOf(entry, item.side).signature === item.signature;
  });
}
