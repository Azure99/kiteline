import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import type { GitOperation, GitReview } from "@kiteline/shared/protocol";
import { GitActions, type GitTarget } from "../src/git/actions";
import { TabDrafts } from "../src/workspace/tab-drafts";
import { GitFeedback } from "../src/git/feedback";
import { DiscardSummary } from "../src/git/change-actions";
import { OperationBar } from "../src/git/operation-bar";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { ApiError } from "../src/lib/api";
import { setLanguagePreference } from "../src/i18n";

vi.mock("../src/git/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/git/actions")>()),
  useGitActivity: (store: GitActions, target: GitTarget) => store.get(target),
}));

const target = { deviceId: "device", workspaceId: "workspace", repoId: "repo" };

function render(element: ReactElement) {
  return renderToStaticMarkup(createElement(TooltipProvider, null, element));
}

function feedback(actions: GitActions) {
  return render(createElement(GitFeedback, { actions, target, onLocate() {}, onTerminal() {} }));
}

afterEach(async () => {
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
  expect(markup).toContain("Result unknown");
  expect(markup).toContain("Diff unavailable");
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
    const result = { stdout: stderr, stderr, truncated: false, headOid: null };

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

test("pending feedback offers cancellation without dismissal and successful index changes stay silent", async () => {
  await setLanguagePreference("en");
  const actions = new GitActions(new TabDrafts());
  const value = actions.get(target);

  value.request = { id: "request", method: "git.fetch", phase: "queued", cancelling: false };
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
  value.request = undefined;
  for (const method of ["git.stage", "git.unstage"] as const) {
    value.completion = { method, outcome: "succeeded", result: { changedPaths: ["file"] } };
    expect(feedback(actions)).toBe("");
  }
});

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
      ["git.pull", "Pull"],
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
