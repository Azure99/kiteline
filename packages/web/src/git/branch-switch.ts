import type { TFunction } from "i18next";
import { programWarningConfirmation } from "./program-warning";
import type { Branch } from "@kiteline/shared/protocol";
import type { GitActions, GitCompletion, GitWriteTarget } from "./actions";

export function switchBranch({
  actions,
  target,
  branch,
  t,
  programWarning,
}: {
  actions: GitActions;
  target: GitWriteTarget;
  branch: Pick<Branch, "name" | "oid">;
  t: TFunction;
  programWarning?: string;
}): Promise<GitCompletion | undefined> | undefined {
  if (programWarning) {
    const confirmation = programWarningConfirmation(
      t,
      t(($) => $.git.switchConfirm, { name: branch.name }),
      programWarning,
    );

    if (!window.confirm(confirmation)) {
      return;
    }
  }

  return actions.run(target, "git.branch.switch", { name: branch.name, refOid: branch.oid });
}
