import { afterEach, expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Diff, Hunk, getChangeKey, parseDiff } from "react-diff-view";
import {
  diffCommentLine,
  diffCommentRows,
  findDiffCommentRow,
  DiffCommentEditor,
  formatDiffComment,
  type DiffCommentSource,
} from "../src/git/diff-comment";
import { ApiError } from "../src/lib/api";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { SessionListError } from "../src/devices/session-list-error";
import { setLanguagePreference } from "../src/i18n";

afterEach(async () => {
  await setLanguagePreference("auto");
});

const sources: { source: DiffCommentSource; label: string }[] = [
  { source: { side: "worktree" }, label: "unstaged" },
  { source: { side: "staged" }, label: "staged" },
  { source: { side: "commit", commitOid: "1a2b3c4d5e6f7890" }, label: "commit 1a2b3c4d" },
  { source: { side: "compare", baseName: "origin/main" }, label: "vs origin/main" },
];

test.each(sources)(
  "diff comments identify $label and preserve inserted content",
  ({ source, label }) => {
    expect(
      formatDiffComment(
        {
          path: "src/main.ts",
          source,
          change: {
            type: "insert",
            isInsert: true,
            lineNumber: 2,
            content: "  return `Welcome, ${name}!`;",
          },
        },
        "改成从配置里读问候语。",
      ),
    ).toBe(`src/main.ts:2 (${label})\n+  return \`Welcome, \${name}!\`;\n\n改成从配置里读问候语。`);
  },
);

test.each(sources)(
  "deleted rename lines identify the old path and line in $label",
  ({ source, label }) => {
    expect(
      formatDiffComment(
        {
          path: "src/old.ts",
          source,
          change: {
            type: "delete",
            isDelete: true,
            lineNumber: 2,
            content: "const oldName = true;",
          },
        },
        "Keep this check.",
      ),
    ).toBe(`src/old.ts:2 (${label}, old line)\n-const oldName = true;\n\nKeep this check.`);
  },
);

test("context lines use their new line number and retain the space prefix", () => {
  expect(
    formatDiffComment(
      {
        path: "src/new.ts",
        source: { side: "staged" },
        change: {
          type: "normal",
          isNormal: true,
          oldLineNumber: 2,
          newLineNumber: 4,
          content: "  keep();",
        },
      },
      "Explain this call.",
    ),
  ).toBe("src/new.ts:4 (staged)\n   keep();\n\nExplain this call.");
});

test("a parsed rename quotes deletions from the old path and insertions and context from the new path", () => {
  const patch = `diff --git a/src/old.ts b/src/new.ts
similarity index 50%
rename from src/old.ts
rename to src/new.ts
index 8baef1b..792b3b2 100644
--- a/src/old.ts
+++ b/src/new.ts
@@ -1,2 +1,2 @@
 keep();
-old();
+updated();
`;

  const file = parseDiff(patch)[0]!;
  const [context, removed, inserted] = file.hunks[0]!.changes;

  expect(removed?.type).toBe("delete");
  expect(inserted?.type).toBe("insert");
  const oldReference = diffCommentLine(file, removed!, "old");
  const newReference = diffCommentLine(file, inserted!, "new");
  const contextReference = diffCommentLine(file, context!, "old");

  expect(formatDiffComment({ ...oldReference, source: { side: "staged" } }, "Keep it.")).toBe(
    "src/old.ts:2 (staged, old line)\n-old();\n\nKeep it.",
  );

  expect(formatDiffComment({ ...newReference, source: { side: "staged" } }, "Check it.")).toBe(
    "src/new.ts:2 (staged)\n+updated();\n\nCheck it.",
  );

  expect(formatDiffComment({ ...contextReference, source: { side: "staged" } }, "Explain.")).toBe(
    "src/new.ts:1 (staged)\n keep();\n\nExplain.",
  );
});

test("comment rows cover both split sides and keep a reference when the layout changes", () => {
  const file = parseDiff(`diff --git a/src/main.ts b/src/main.ts
index 8baef1b..792b3b2 100644
--- a/src/main.ts
+++ b/src/main.ts
@@ -1,2 +1,2 @@
 keep();
-old();
+updated();
`)[0]!;

  const split = diffCommentRows(file, file, "split");

  expect(split.map(({ line }) => ({ content: line.change.content, side: line.side }))).toEqual([
    { content: "keep();", side: "old" },
    { content: "keep();", side: "new" },
    { content: "old();", side: "old" },
    { content: "updated();", side: "new" },
  ]);

  const unified = diffCommentRows(file, file, "unified");

  expect(unified.map(({ line }) => line.change.content)).toEqual([
    "keep();",
    "old();",
    "updated();",
  ]);

  for (const row of split) {
    expect(findDiffCommentRow(unified, row.line)).toBeDefined();
  }

  for (const row of unified) {
    expect(findDiffCommentRow(split, row.line)).toBeDefined();
  }

  const original = split.find(({ line }) => line.change.type === "delete")!.line;

  expect(
    findDiffCommentRow(split, {
      ...original,
      change: { ...original.change, content: "changed();" },
    }),
  ).toBeUndefined();
});

test("a split context line has one comment editor and disables adding without a terminal", async () => {
  await setLanguagePreference("en");

  const file = parseDiff(`diff --git a/src/main.ts b/src/main.ts
index 8baef1b..792b3b2 100644
--- a/src/main.ts
+++ b/src/main.ts
@@ -1,2 +1,2 @@
 keep();
-old();
+updated();
`)[0]!;

  const context = file.hunks[0]!.changes.find((change) => change.type === "normal")!;

  const editor = createElement(DiffCommentEditor, {
    deviceId: "device",
    terminals: [],
    listLoaded: true,
    text: "Please check this line.",
    onTarget() {},
    onText() {},
    onAdd() {},
    onCancel() {},
    onOpenTerminal() {},
  });

  const markup = renderToStaticMarkup(
    createElement(Diff, {
      diffType: file.type,
      hunks: file.hunks,
      viewType: "split",
      widgets: { [getChangeKey(context)]: editor },
      children: (hunks) => hunks.map((hunk) => createElement(Hunk, { key: hunk.content, hunk })),
    }),
  );

  expect(markup.match(/<textarea\b/g)).toHaveLength(1);
  expect(markup).toContain("Open workspace terminal");
  expect(markup).toMatch(/<button[^>]*disabled[^>]*>Add to compose<\/button>/);
});

test("an unfinished first terminal read keeps its status instead of claiming there are no terminals", async () => {
  await setLanguagePreference("en");

  const markup = renderToStaticMarkup(
    createElement(DiffCommentEditor, {
      deviceId: "device",
      terminals: [],
      listLoaded: false,
      loadingLabel: "Reading",
      text: "Please check this line.",
      onTarget() {},
      onText() {},
      onAdd() {},
      onCancel() {},
      onOpenTerminal() {},
    }),
  );

  expect(markup).toContain('role="status"');
  expect(markup).toContain("Reading");
  expect(markup).not.toContain("Open workspace terminal");
});

test.each([
  { language: "en", description: "The terminal list could not be read", dismiss: "Dismiss" },
  { language: "zh-CN", description: "无法读取终端列表", dismiss: "关闭提示" },
])(
  "a device terminal-list error preserves its reason and diagnostic in $language",
  async ({ language, description, dismiss }) => {
    await setLanguagePreference(language === "en" ? "en" : "zh-CN");

    const markup = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SessionListError, {
          describeList: true,
          error: new ApiError("io_error", "Session database could not be opened", "failed", {
            database: "sessions",
          }),
          onDismiss() {},
        }),
      ),
    );

    expect(markup).toContain(description);
    expect(markup).toContain("Session database could not be opened");
    expect(markup).toContain("sessions");
    expect(markup).toContain(`aria-label="${dismiss}"`);
  },
);
