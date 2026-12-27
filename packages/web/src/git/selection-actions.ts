import type { DiscardScope, GitChangeSide, GitReview } from "@kiteline/shared/protocol";
import type { DraftStore } from "../files/drafts";
import type { GitActions, GitCompletion, GitWriteTarget } from "./actions";
import { confirmDiskVersion } from "./change-actions";
import type { ChangeSelection } from "./selection";

export function createChangeActions({
  actions,
  target,
  store,
  repoPath,
  selected,
  consume,
}: {
  actions: GitActions;
  target: GitWriteTarget;
  store: DraftStore;
  repoPath: string;
  selected: ChangeSelection[];
  consume: (completed: ChangeSelection[]) => void;
}) {
  function capture(paths: string[], sides: GitChangeSide[]): ChangeSelection[] {
    return selected.filter((item) => paths.includes(item.path) && sides.includes(item.side));
  }

  async function consumeAfterSuccess(
    captured: ChangeSelection[],
    pending: Promise<GitCompletion | undefined>,
  ) {
    const completion = await pending;

    if (completion?.outcome === "succeeded") {
      consume(captured);
    }
  }

  return {
    async index(expectedChanges: Record<string, string>, kind: "stage" | "unstage"): Promise<void> {
      const paths = Object.keys(expectedChanges);

      if (kind === "stage" && !confirmDiskVersion(store, target, repoPath, paths)) {
        return;
      }

      const sides: GitChangeSide[] = kind === "stage" ? ["worktree", "conflict"] : ["staged"];
      const captured = capture(paths, sides);

      await consumeAfterSuccess(
        captured,
        actions.run(target, kind === "stage" ? "git.stage" : "git.unstage", {
          expectedChanges,
        }),
      );
    },
    async discard(review: GitReview, scope: DiscardScope) {
      const sides: GitChangeSide[] =
        scope === "all" ? ["worktree", "staged", "conflict"] : ["worktree"];

      const captured = capture(review.paths, sides);

      await consumeAfterSuccess(
        captured,
        actions.run(target, "git.discard", {
          paths: review.paths,
          scope,
          reviewToken: review.reviewToken,
        }),
      );
    },
  };
}
