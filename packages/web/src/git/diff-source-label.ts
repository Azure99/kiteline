import type { TFunction } from "i18next";
import type { DiffTarget } from "../workspace/pages";

export const shortOidLength = 8;

export function branchName(ref: string): string {
  return ref.replace(/^refs\/(heads|remotes)\//, "");
}

export function diffSourceLabel(t: TFunction, target: DiffTarget): string {
  if (target.side === "commit") {
    const commit = `${t(($) => $.git.commit)} ${target.commitOid.slice(0, shortOidLength)}`;

    if (target.parentOid && target.commit?.parents.length !== 1) {
      return `${commit} ← ${target.parentOid.slice(0, shortOidLength)}`;
    }

    return commit;
  }

  if (target.side === "compare") {
    const base = target.baseRef
      ? branchName(target.baseRef)
      : target.baseOid.slice(0, shortOidLength);

    const tip = target.tipOid ? target.tipOid.slice(0, shortOidLength) : t(($) => $.git.worktree);

    return `${base} → ${target.tipRef ? branchName(target.tipRef) : tip}`;
  }

  return target.side === "staged" ? t(($) => $.git.index) : t(($) => $.git.worktree);
}
