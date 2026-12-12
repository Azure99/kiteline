import type { Branch } from "@kiteline/shared/protocol";
import type { GitActions, GitCompletion, GitTarget } from "./actions";

export function switchBranch({
  actions,
  target,
  branch,
  confirmation,
}: {
  actions: GitActions;
  target: GitTarget;
  branch: Pick<Branch, "name" | "oid">;
  confirmation?: string;
}): Promise<GitCompletion | undefined> | undefined {
  if (confirmation && !window.confirm(confirmation)) return;
  return actions.run(target, "git.branch.switch", { name: branch.name, refOid: branch.oid });
}
