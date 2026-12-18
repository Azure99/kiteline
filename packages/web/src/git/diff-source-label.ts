import type { TFunction } from "i18next";
import type { DiffTarget } from "./diff-view";

const shortOidLength = 8;

export function diffSourceLabel(t: TFunction, target: DiffTarget): string {
  if (target.side === "commit") {
    const commitLabel = target.commitOid.slice(0, shortOidLength);

    if (target.parentOid) {
      return `${commitLabel} ← ${target.parentOid.slice(0, shortOidLength)}`;
    }

    return commitLabel;
  }

  if (target.side === "compare") {
    return t(($) => $.git.compareBase, { base: target.baseName });
  }

  if (target.side === "staged") {
    return t(($) => $.git.index);
  }

  return t(($) => $.git.worktree);
}
