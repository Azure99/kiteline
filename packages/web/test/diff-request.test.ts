import { expect, test } from "vitest";
import { diffRequestParams, type DiffTarget } from "../src/git/diff-view";
import { diffPageId } from "../src/workspace/pages";

test("an untracked comparison uses the worktree RPC while retaining its page identity", () => {
  const target: DiffTarget = {
    side: "compare",
    path: "src/example.ts",
    baseRef: "refs/remotes/origin/main",
    baseName: "origin/main",
    untracked: true,
  };

  expect(diffRequestParams({ workspaceId: "workspace", repoId: "repo", target })).toEqual({
    workspaceId: "workspace",
    repoId: "repo",
    side: "worktree",
    path: target.path,
  });

  expect(diffPageId("repo", target)).not.toBe(
    diffPageId("repo", { ...target, untracked: undefined }),
  );

  expect(diffPageId("repo", target)).not.toBe(
    diffPageId("repo", { ...target, baseRef: "refs/heads/another-base" }),
  );

  expect(
    diffRequestParams({
      workspaceId: "workspace",
      repoId: "repo",
      target: { ...target, untracked: false },
    }),
  ).toEqual({
    workspaceId: "workspace",
    repoId: "repo",
    side: "compare",
    baseRef: target.baseRef,
    path: target.path,
  });
});
