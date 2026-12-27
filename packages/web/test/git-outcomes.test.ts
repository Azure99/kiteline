import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, assert, expect, test, vi } from "vitest";
import type { GitOperation, GitOutput, GitReview } from "@kiteline/shared/protocol";
import { GitActions, type GitCompletion, type GitTarget } from "../src/git/actions";
import { TabDrafts } from "../src/workspace/tab-drafts";
import { GitFeedback } from "../src/git/feedback";
import { DiscardSummary } from "../src/git/change-actions";
import { OperationBar } from "../src/git/operation-bar";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { ApiError, errorMessage } from "../src/lib/api";
import { i18n, setLanguagePreference } from "../src/i18n";
import { gitResultLabel } from "../src/i18n/git";
import type { WriteResult } from "../src/lib/events";

vi.mock("../src/git/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/git/actions")>()),
  useGitActivity: (store: GitActions, target: GitTarget) => store.get(target),
}));

const target = {
  deviceId: "device",
  workspaceId: "workspace",
  repoId: "repo",
  commonDir: "/repo/.git",
};

function render(element: ReactElement) {
  return renderToStaticMarkup(createElement(TooltipProvider, null, element));
}

function feedback(actions: GitActions) {
  return render(createElement(GitFeedback, { actions, target, onLocate() {}, onTerminal() {} }));
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await setLanguagePreference("auto");
});

test.each([
  ["failed", "Not completed"],
  ["unknown", "Result unknown"],
  ["partial", "Partially completed"],
] as const)(
  "Git feedback preserves the %s outcome and full diagnostics",
  async (outcome, label) => {
    await setLanguagePreference("en");
    const actions = new GitActions(new TabDrafts());
    const value = actions.get(target);
    const stderr = "first diagnostic\nsecond diagnostic\n";

    const error = new ApiError(
      "io_error",
      stderr.trim(),
      outcome,
      { blockedPaths: ["blocked.txt"], invalidPaths: ["invalid bytes"], truncated: true },
      {
        stdout: "standard output\n",
        stderr,
        truncated: true,
        changedPaths: outcome === "partial" ? ["changed.txt"] : [],
      },
    );

    value.completion = { method: "git.stage", outcome, error };
    const markup = feedback(actions);

    expect(markup).toContain(`Stage · ${label}`);
    expect(markup).toContain("standard output\n");
    expect(markup).toContain(stderr);
    expect(markup.match(/first diagnostic/g)).toHaveLength(1);
    expect(markup).toContain("Only the beginning of the output was retained");
    if (outcome === "partial") {
      expect(markup).toContain("changed.txt");
    }

    expect(markup).toContain("blocked.txt");
    expect(markup).toContain("Non-UTF-8 path: invalid bytes");
    expect(markup).toContain("Additional blocking paths are not shown");
    expect(markup).toContain("io_error");
    expect(markup).toContain("blockedPaths");
    expect(markup).toContain('aria-label="Close"');
  },
);

test("an unreadable post-commit diff still shows the confirmed commit ID", async () => {
  await setLanguagePreference("en");
  const actions = new GitActions(new TabDrafts());
  const commitOid = "ab".repeat(20);

  const error = new ApiError("io_error", "Diff unavailable", "unknown", undefined, {
    committed: true,
    commitOid,
  });

  actions.get(target).completion = { method: "git.commit", outcome: "unknown", error };
  const markup = feedback(actions);

  expect(markup).toContain(commitOid);
  expect(markup).toContain("Committed. Verification was incomplete.");
  expect(markup).not.toContain("Result unknown");
  expect(markup).toContain("Diff unavailable");
});

test.each([
  {
    language: "zh-CN",
    warning: "Git 报错，可能已有改变，请核对",
    unknown: "结果未知",
    branch: "已创建分支并切换",
    commit: "已提交，未完成核对",
    truncated: "输出仅保留前段",
  },
  {
    language: "en",
    warning: "Git reported an error. Check for changes that may have taken effect.",
    unknown: "Result unknown",
    branch: "Branch created and checked out",
    commit: "Committed. Verification was incomplete.",
    truncated: "Only the beginning of the output was retained",
  },
] as const)(
  "Git diagnostics distinguish command failure from observed changes in $language",
  async ({ language, warning, unknown, branch, commit, truncated }): Promise<void> => {
    await setLanguagePreference(language);
    const actions: GitActions = new GitActions(new TabDrafts());
    const activity: ReturnType<GitActions["get"]> = actions.get(target);
    const rejection: string = "remote: protected branch\n";
    const pushed: string = "new branch topic\n";

    activity.completion = {
      method: "git.push",
      outcome: "unknown",
      error: new ApiError("io_error", rejection.trim(), "unknown", undefined, {
        stdout: pushed,
        stderr: rejection,
        exitCode: 1,
        truncated: true,
      }),
    };

    const push: string = feedback(actions);

    expect(push).toContain(warning);
    expect(push).not.toContain(unknown);
    expect(push).toContain(rejection);
    expect(push).toContain(pushed);
    expect(push).toContain(truncated);

    const conflict: string = "CONFLICT (content): Merge conflict in f\n";

    activity.completion = {
      method: "git.pull",
      outcome: "unknown",
      error: new ApiError("io_error", "Git command failed", "unknown", undefined, {
        stdout: conflict,
        stderr: "",
        exitCode: 1,
      }),
    };

    const pull: string = feedback(actions);

    expect(pull).toContain(warning);
    expect(pull).toContain(conflict);
    expect(pull).not.toContain("Git command failed");

    const hook: string = "post-checkout failed\n";

    activity.completion = {
      method: "git.branch.create",
      outcome: "partial",
      error: new ApiError("io_error", hook.trim(), "partial", undefined, {
        created: true,
        switched: true,
        exitCode: 1,
        stderr: hook,
      }),
    };

    const switched: string = feedback(actions);

    expect(switched).toContain(warning);
    expect(switched).toContain(branch);
    expect(switched).toContain(hook);

    activity.completion = {
      method: "git.commit",
      outcome: "unknown",
      error: new ApiError("cancelled", "Verification cancelled", "unknown", undefined, {
        committed: true,
      }),
    };

    const written: string = feedback(actions);

    expect(written).toContain(commit);
    expect(written).not.toContain(warning);
    expect(written).not.toContain(unknown);
  },
);

test.each([
  {
    code: "io_error",
    result: { exitCode: 1, stderr: "pre-commit refused\n" },
    expected: "Git 报错，可能已有改变，请核对。",
  },
  {
    code: "cancelled",
    result: { committed: true },
    expected: "已提交，未完成核对。",
  },
])(
  "a recovered commit with $code has the same notice and panel heading",
  async ({ code, result, expected }): Promise<void> => {
    await setLanguagePreference("zh-CN");
    vi.stubGlobal("window", new EventTarget());
    const notices: WriteResult[] = [];
    const actions: GitActions = new GitActions(new TabDrafts());

    window.addEventListener("kiteline:write-result", ({ detail }): void => {
      notices.push(detail);
    });

    vi.spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new TypeError("Lost response"))
      .mockImplementationOnce(
        async (): Promise<Response> =>
          Response.json({
            id: actions.get(target).request?.id,
            outcome: "unknown",
            error: { code, message: "commit diagnostic" },
            result,
          }),
      );

    const completion: GitCompletion | undefined = await actions.run(target, "git.commit", {
      message: "Report",
      indexToken: "index",
    });

    expect(completion?.outcome).toBe("unknown");
    expect(notices).toMatchObject([{ status: "checking" }, { status: "git" }]);
    const notice: WriteResult | undefined = notices.at(-1);

    assert(notice?.status === "git");
    const heading: string = gitResultLabel(i18n.t, notice);

    expect(heading).toContain(expected);
    expect(heading).not.toContain("结果未知");
    expect(feedback(actions)).toContain(heading);
  },
);

test.each([
  {
    method: "git.branch.switch",
    line: "error: unable to unlink old 'locked.txt': Invalid argument",
  },
  { method: "git.branch.create", line: "错误：unable to create file notes.txt: Permission denied" },
  { method: "git.pull", line: "警告：unable to unlink 'old.txt': Permission denied" },
  { method: "git.continue", line: "Rebasing (2/2)\rwarning: unable to unlink 'old.txt'" },
  { method: "git.abort", line: "error: unable to write file .gitignore" },
  { method: "git.pull", line: "error: unable to create symlink docs: Operation not permitted" },
] as const)(
  "$method warns about a successful command that reports $line",
  async ({ method, line }): Promise<void> => {
    await setLanguagePreference("zh-CN");
    const actions = new GitActions(new TabDrafts());
    const result: GitOutput = { stdout: "M\tnotes.txt\n", stderr: line, truncated: false };

    actions.get(target).completion = { method, outcome: "succeeded", result };
    const markup: string = feedback(actions);

    expect(markup).toContain("已完成，但有文件没能更新或删除");
    expect(markup).toContain('role="alert"');
    expect(markup).toContain(result.stdout);
    expect(markup).toContain("unable to");
    expect(markup).not.toContain("Git 报错");
  },
);

test.each([
  { method: "git.branch.switch", stderr: "Switched to branch 'topic'" },
  {
    method: "git.branch.switch",
    stderr: "warning: unable to rmdir 'submodule': Directory not empty",
  },
  { method: "git.branch.create", stderr: "warning: LF will be replaced by CRLF" },
  { method: "git.pull", stderr: "warning: unable to unlink '.git/objects/pack/p.idx'" },
  {
    method: "git.fetch",
    stderr: "warning: unable to unlink old 'C:\\project\\.git\\objects\\pack\\p.idx'",
  },
  { method: "git.pull", stderr: "remote: error: unable to unlink old 'notes.txt'\nUpdating refs" },
  { method: "git.push", stderr: "remote: warning: unable to create file notes.txt" },
] as const)(
  "$method reports ordinary success for $stderr",
  async ({ method, stderr }): Promise<void> => {
    await setLanguagePreference("en");
    const actions = new GitActions(new TabDrafts());
    const result: GitOutput = { stdout: "M\tnotes.txt\n", stderr, truncated: false };

    actions.get(target).completion = { method, outcome: "succeeded", result };
    const markup: string = feedback(actions);

    expect(markup).toContain(" · Completed");
    expect(markup).not.toContain("Git could not update or delete");
    expect(markup).toContain(result.stdout);
    expect(markup).not.toContain('role="alert"');
  },
);

test("a recovered warning and its output survive successful index changes until dismissed", async (): Promise<void> => {
  await setLanguagePreference("zh-CN");
  vi.stubGlobal("window", new EventTarget());
  const actions = new GitActions(new TabDrafts());
  const notices: WriteResult[] = [];

  window.addEventListener("kiteline:write-result", ({ detail }): void => {
    notices.push(detail);
  });

  const diagnostic: string = "error: unable to unlink locked.txt: Permission denied\n";

  const result: GitOutput = {
    stdout: "M\tlocked.txt\n",
    stderr: diagnostic,
    truncated: true,
  };

  const activity = actions.get(target);

  vi.spyOn(globalThis, "fetch")
    .mockRejectedValueOnce(new TypeError("Lost response"))
    .mockImplementationOnce(async () =>
      Response.json({ id: activity.request?.id, outcome: "succeeded", result }),
    )
    .mockImplementation(async () =>
      Response.json({
        id: activity.request?.id,
        outcome: "succeeded",
        result: { changedPaths: ["locked.txt"] },
      }),
    );

  await actions.run(target, "git.branch.switch", { name: "topic", refOid: "a".repeat(40) });
  const notice: WriteResult | undefined = notices.at(-1);

  assert(notice?.status === "git");
  const heading: string = gitResultLabel(i18n.t, notice);

  expect(heading).toContain("有文件没能更新或删除");
  const warning: string = feedback(actions);

  expect(warning).toContain(heading);
  expect(warning).toContain(diagnostic);
  expect(warning).toContain("输出仅保留前段");

  const selection = { expectedChanges: { "locked.txt": "reviewed" } };

  for (const method of ["git.stage", "git.unstage"] as const) {
    const completion = await actions.run(target, method, selection);

    expect(completion).toMatchObject({ method, outcome: "succeeded" });
    const afterStaging: string = feedback(actions);

    expect(afterStaging).toContain(heading);
    expect(afterStaging).toContain(diagnostic);
    expect(afterStaging).toContain("输出仅保留前段");
  }

  actions.dismiss(target);
  await actions.run(target, "git.stage", selection);
  expect(feedback(actions)).toBe("");
});

test("a staging error takes precedence over a warning about stale files", async (): Promise<void> => {
  await setLanguagePreference("en");
  vi.stubGlobal("window", new EventTarget());
  const actions = new GitActions(new TabDrafts());
  const activity = actions.get(target);

  activity.completion = {
    method: "git.pull",
    outcome: "succeeded",
    result: { stdout: "", stderr: "warning: unable to unlink 'locked.txt'", truncated: false },
  };

  expect(feedback(actions)).toContain("Git could not update or delete");

  vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () =>
    Response.json({
      id: activity.request?.id,
      outcome: "failed",
      error: { code: "conflict", message: "The staged version changed" },
    }),
  );

  await actions.run(target, "git.stage", { expectedChanges: { "locked.txt": "reviewed" } });
  expect(feedback(actions)).toContain("The staged version changed");
});

test.each([
  {
    cause: "external termination",
    error: new ApiError("io_error", "Stopped", "unknown", undefined, { exitCode: null }),
  },
  { cause: "connection loss", error: new ApiError("offline", "Disconnected", "unknown") },
])("pull asks to check the worktree after $cause", async ({ error }): Promise<void> => {
  await setLanguagePreference("zh-CN");
  const actions: GitActions = new GitActions(new TabDrafts());

  actions.get(target).completion = { method: "git.pull", outcome: "unknown", error };
  const markup: string = feedback(actions);

  expect(markup).toContain("拉取可能只改了一部分文件，请核对。");
  expect(markup).not.toContain("Git 报错");
  expect(markup).toContain(error.message);
});

test("Git feedback leaves an absent outcome unlabeled", async () => {
  await setLanguagePreference("en");
  const actions = new GitActions(new TabDrafts());
  const value = actions.get(target);

  value.completion = {
    method: "git.fetch",
    outcome: undefined,
    error: new ApiError("offline", "Device is offline"),
  };

  const markup = feedback(actions);

  expect(markup).toContain("Fetch");
  expect(markup).toContain("Device is offline");
  expect(markup).not.toContain("Fetch ·");
});

test("Git feedback merges identical streams while retaining a distinct error message", async () => {
  await setLanguagePreference("en");
  const actions = new GitActions(new TabDrafts());
  const value = actions.get(target);

  value.completion = {
    method: "git.fetch",
    outcome: "unknown",
    error: new ApiError("io_error", "connection interrupted", "unknown", undefined, {
      stdout: "same output\nnext line\n",
      stderr: "same output\nnext line\n",
    }),
  };

  const markup = feedback(actions);

  expect(markup).toContain("connection interrupted\nsame output\nnext line\n");
  expect(markup.match(/same output/g)).toHaveLength(1);
});

test.each([
  ["Previous progress line\r\u001b[KDone.\n", "Done.\n"],
  [
    "Rebasing (2/3)\rRebasing (3/3)\r\r\u001b[KSuccessfully rebased and updated refs/heads/topic.\n",
    "Successfully rebased and updated refs/heads/topic.\n",
  ],
  [
    "Rebasing (2/3)\r" + " ".repeat(80) + "\rSuccessfully rebased.\n",
    "Successfully rebased." + " ".repeat(59) + "\n",
  ],
  ["first diagnostic\r\nsecond diagnostic\r\n", "first diagnostic\nsecond diagnostic\n"],
  ["abcdef\rXY", "XYcdef"],
  ["Rebasing (2/3)\r", "Rebasing (2/3)"],
])(
  "Git feedback applies line overwrites after merging identical streams: %j",
  async (stderr, diagnostic) => {
    await setLanguagePreference("en");
    const actions = new GitActions(new TabDrafts());
    const result: GitOutput = { stdout: stderr, stderr, truncated: false };

    actions.get(target).completion = { method: "git.continue", outcome: "succeeded", result };
    const markup = feedback(actions);

    expect(markup).toContain("Continue · Completed");
    expect(markup).toContain(`>${diagnostic}</pre>`);
    expect(markup).not.toContain("\r");
    expect(markup).not.toContain("\u001b[K");
    expect(result.stdout).toBe(stderr);
    expect(result.stderr).toBe(stderr);
  },
);

test.each([
  [
    "\r\u001b[Kfirst diagnostic\n\r\u001b[Ksecond diagnostic\n",
    "first diagnostic\nsecond diagnostic\n",
  ],
  ["Rebasing (1/3)\rRebasing (2/3)\rerror: could not apply abc\n", "error: could not apply abc\n"],
  [
    "remote: hook rejection reason        \rremote: \nremote rejected\n",
    "remote: hook rejection reason        \nremote rejected\n",
  ],
])(
  "failed Git feedback preserves diagnostics after raw error deduplication: %j",
  async (stderr, diagnostic) => {
    await setLanguagePreference("en");
    const actions = new GitActions(new TabDrafts());

    const error = new ApiError("io_error", stderr.trim(), "failed", undefined, {
      stdout: "standard output\n",
      stderr,
    });

    actions.get(target).completion = { method: "git.continue", outcome: "failed", error };
    const markup = feedback(actions);

    expect(error.message).not.toBe(stderr);
    expect(markup).toContain("Continue · Not completed");
    expect(markup).toContain("standard output\n\n" + diagnostic);
    expect(markup.split(diagnostic)).toHaveLength(2);
    expect(markup).not.toContain("\r");
    expect(markup).not.toContain("\u001b[K");
    expect(error.message).toBe(stderr.trim());
    expect(error.result).toEqual({ stdout: "standard output\n", stderr });
  },
);

test("pending feedback offers cancellation without dismissal", async () => {
  await setLanguagePreference("en");
  const actions = new GitActions(new TabDrafts());
  const value = actions.get(target);

  value.request = {
    id: "request",
    target,
    method: "git.fetch",
    phase: "queued",
    cancelling: false,
  };

  const markup = feedback(actions);

  expect(markup).toContain("Fetch · queued");
  expect(markup).toContain("Cancel operation");
  expect(markup).not.toContain('aria-label="Close"');
  value.request.cancelError = new ApiError("io_error", "Cancellation failed");
  const cancellation = feedback(actions);

  expect(cancellation).toContain("Fetch · queued");
  expect(cancellation).toContain("Cancellation failed");
  expect(cancellation).toContain("Cancel operation");
  expect(cancellation).not.toContain('aria-label="Close"');
  expect(cancellation).not.toContain("Not completed");
});

test("a linked worktree shows the blocker without borrowing cancellation or results", async (): Promise<void> => {
  await setLanguagePreference("en");
  const actions = new GitActions(new TabDrafts());
  const owner = { ...target, repoId: "source" };
  const activity = actions.get(owner);

  activity.request = {
    id: "pull",
    target: owner,
    method: "git.pull",
    phase: "running",
    cancelling: false,
    cancelError: new ApiError("io_error", "Local cancellation failed"),
  };

  const blocked = feedback(actions);

  expect(blocked).toContain("Waiting for another operation");
  expect(blocked).toContain("Pull · running");
  expect(blocked).not.toContain("Cancel operation");
  expect(blocked).not.toContain("Local cancellation failed");

  const current = actions.get(target);

  current.completion = {
    method: "git.fetch",
    outcome: "succeeded",
    result: { stdout: "current worktree", stderr: "", truncated: false },
  };

  expect(feedback(actions)).toContain("current worktree");

  activity.request = undefined;

  activity.completion = {
    method: "git.pull",
    outcome: "unknown",
    error: new ApiError("cancelled", "Pull stopped", "unknown"),
  };

  const finished = feedback(actions);

  expect(finished).toContain("current worktree");
  expect(finished).not.toContain("Pull stopped");
  expect(finished).not.toContain("Waiting for another operation");
});

test("queued writes show live progress and a refused save keeps the reason", async (): Promise<void> => {
  await setLanguagePreference("zh-CN");
  const actions: GitActions = new GitActions(new TabDrafts());
  const value = actions.get(target);

  value.request = {
    id: "queued",
    target,
    method: "git.stage",
    phase: "queued",
    waitingFor: "git.discard",
    cancelling: false,
  };

  expect(feedback(actions)).toContain("正在等待丢弃完成");

  const blocked: ApiError = new ApiError("busy", "Git had reserved this location", "failed", {
    waitingFor: "git.pull",
  });

  expect(errorMessage(blocked, { context: "save", diagnostic: false })).toBe(
    "没有保存。当时 Git 的“拉取”操作占用了该位置。结束后请再保存一次。",
  );

  expect(errorMessage(new ApiError("busy", "Other"), { diagnostic: false })).toBe("资源正忙。");
  await setLanguagePreference("en");

  expect(errorMessage(blocked, { diagnostic: false })).toBe(
    "Git had reserved this path for “Pull”. Try again once it finishes.",
  );
});

test("a Git reservation only suggests a direct retry for confirmed failures", async (): Promise<void> => {
  await setLanguagePreference("en");
  const details: { waitingFor: string } = { waitingFor: "git.pull" };
  const message: string = "Git had reserved this location";
  const reason: string = "Git had reserved this path for “Pull”.";

  expect(
    errorMessage(new ApiError("busy", message, "failed", details), { diagnostic: false }),
  ).toBe(reason + " Try again once it finishes.");

  expect(
    errorMessage(new ApiError("busy", message, "partial", details), { diagnostic: false }),
  ).toBe("The operation was only partially completed. " + reason);

  expect(
    errorMessage(new ApiError("busy", message, "unknown", details), { diagnostic: false }),
  ).toBe("Result unknown. The operation may have taken effect. " + reason);
});

test.each(["cancelled", "timeout"])(
  "pull feedback distinguishes an unstarted %s from a possible partial write",
  async (code) => {
    await setLanguagePreference("zh-CN");
    const actions = new GitActions(new TabDrafts());
    const value = actions.get(target);

    value.completion = {
      method: "git.pull",
      outcome: "failed",
      error: new ApiError(code, "Stopped", "failed"),
    };

    expect(feedback(actions)).toContain(
      code === "cancelled" ? "已取消，拉取尚未开始" : "已超时，拉取尚未开始",
    );

    value.completion = {
      method: "git.pull",
      outcome: "unknown",
      error: new ApiError(code, "Stopped", "unknown"),
    };

    expect(feedback(actions)).toContain(code === "cancelled" ? "结果未知" : "已超时");
    expect(feedback(actions)).toContain("可能只改了一部分文件，请核对");
  },
);

test("successful feedback names Fetch and shows the actual commit OID for a commit", async () => {
  await setLanguagePreference("en");
  const actions = new GitActions(new TabDrafts());
  const value = actions.get(target);

  value.completion = {
    method: "git.fetch",
    outcome: "succeeded",
    result: { stdout: "Fetched refs\n", stderr: "", truncated: false },
  };

  expect(feedback(actions)).toContain("Fetch · Completed");
  expect(feedback(actions)).toContain("Fetched refs\n");
  const oid = "0123456789abcdef0123456789abcdef01234567";

  value.completion = { method: "git.commit", outcome: "succeeded", result: { commitOid: oid } };
  const markup = feedback(actions);

  expect(markup).toContain(`Commit: ${oid}`);
  const patch = "-75\n+100";

  value.completion = {
    method: "git.commit",
    outcome: "succeeded",
    result: { commitOid: oid, unexpectedChanges: { patch, truncated: false } },
  };

  const changed = feedback(actions);

  expect(changed).toContain(oid);
  expect(changed).toContain(patch);
  expect(changed).toContain("differs from what was staged");
});

test("a refused commit names the stale target without blaming unrelated conflicts", async (): Promise<void> => {
  const actions: GitActions = new GitActions(new TabDrafts());
  const activity = actions.get(target);

  const error: ApiError = new ApiError("conflict", "The commit target changed", "failed", {
    reason: "commit_changed",
  });

  activity.completion = { method: "git.commit", outcome: "failed", error };
  await setLanguagePreference("en");
  expect(feedback(actions)).toContain("Nothing was committed");
  await setLanguagePreference("zh-CN");
  expect(feedback(actions)).toContain("暂存的内容或提交目标刚变了，没有提交");

  activity.completion = {
    method: "git.commit",
    outcome: "failed",
    error: new ApiError("conflict", "Repository has moved", "failed"),
  };

  expect(feedback(actions)).toContain("Repository has moved");
  expect(feedback(actions)).not.toContain("暂存的内容或提交目标刚变了");
});

test.each(["en", "zh-CN"] as const)(
  "remote action feedback uses the existing Git terms in %s",
  async (language) => {
    await setLanguagePreference(language);
    const actions = new GitActions(new TabDrafts());

    for (const [method, label] of [
      ["git.fetch", "Fetch"],
      ["git.pull", language === "en" ? "Pull" : "拉取"],
      ["git.push", "Push"],
    ] as const) {
      actions.get(target).completion = {
        method,
        outcome: "succeeded",
        result: { stdout: "", stderr: "", truncated: false },
      };

      expect(feedback(actions)).toContain(`${label} ·`);
    }
  },
);

test.each([
  [
    "en",
    "worktree",
    "Delete 2 items",
    "Restore 1 item to the staged version",
    "Deleted files are not moved to the trash.",
  ],
  [
    "en",
    "all",
    "Delete 2 items",
    "Restore 1 item from HEAD, overwriting existing content",
    "Deleted files are not moved to the trash.",
  ],
  ["zh-CN", "worktree", "删除 2 项", "恢复为暂存区中的版本：1 项", "删除时不使用回收站。"],
  ["zh-CN", "all", "删除 2 项", "将 1 项恢复为 HEAD 版本，覆盖现有内容", "删除时不使用回收站。"],
] as const)(
  "discard review groups actual actions with the %s/%s restore source",
  async (language, scope, deletes, restores, warning) => {
    await setLanguagePreference(language);

    const summary: GitReview["summary"] = [
      { path: "restore.txt", action: "restore" },
      { path: "delete one.txt", action: "delete" },
      { path: "delete\ntwo.txt", action: "delete" },
    ];

    const markup = render(createElement(DiscardSummary, { summary, scope }));

    expect(markup).toContain(deletes);
    expect(markup).toContain(restores);
    expect(markup).toContain(warning);
    expect(markup.indexOf(deletes)).toBeLessThan(markup.indexOf(restores));
    for (const entry of summary) {
      expect(markup).toContain(entry.path);
    }
  },
);

test.each([
  ["en", "Unresolved conflicts", "Continue", "Abort", "Merge"],
  ["zh-CN", "有未解决的冲突", "继续", "中止", "合并"],
] as const)(
  "operation conflict hints use the machine field and preserve permissions in %s",
  async (language, translated, continueLabel, abortLabel, operationLabel) => {
    await setLanguagePreference(language);

    const reasons: {
      kind: GitOperation["kind"];
      blocked?: GitOperation["blocked"];
      reason: string;
      displayed: string;
    }[] = [
      {
        kind: "merge",
        blocked: "conflicts",
        reason: "Unmerged files need attention",
        displayed: translated,
      },
      {
        kind: "merge",
        reason: "Resolve and stage conflicting files first",
        displayed: "Resolve and stage conflicting files first",
      },
      {
        kind: "rebase",
        reason: "This rebase contains special steps; continue in the terminal",
        displayed: "This rebase contains special steps; continue in the terminal",
      },
      { kind: "unknown", reason: "Unknown Git operation", displayed: "Unknown Git operation" },
      {
        kind: "rebase",
        reason: "Cannot determine the Git comment prefix; continue in the terminal",
        displayed: "Cannot determine the Git comment prefix; continue in the terminal",
      },
      {
        kind: "unknown",
        reason: "Permission denied reading rebase state",
        displayed: "Permission denied reading rebase state",
      },
    ];

    for (const { kind, blocked, reason, displayed } of reasons) {
      const markup = render(
        createElement(OperationBar, {
          operation: {
            kind,
            token: kind === "unknown" ? undefined : "operation",
            canContinue: false,
            canAbort: kind !== "unknown",
            reason,
            blocked,
          },
          target,
          actions: new GitActions(new TabDrafts()),
          disabled: false,
          onTerminal() {},
        }),
      );

      expect(markup).toContain(displayed);
      if (reason !== displayed) {
        expect(markup).not.toContain(reason);
      }

      const buttons = markup.match(/<button\b[^>]*>[\s\S]*?<\/button>/g)!;

      expect(buttons.find((button) => button.includes(continueLabel))).toMatch(/\sdisabled=/);
      const abort = buttons.find((button) => button.includes(abortLabel));

      expect(abort).toBeDefined();
      if (kind === "unknown") {
        expect(abort).toMatch(/\sdisabled=/);
      } else {
        expect(abort).not.toMatch(/\sdisabled=/);
      }

      if (kind === "merge") {
        expect(markup).toContain(operationLabel);
      }
    }
  },
);
