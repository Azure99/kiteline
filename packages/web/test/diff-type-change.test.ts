import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ViewType } from "react-diff-view";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import type { GitDiff } from "@kiteline/shared/protocol";
import type { DiffCommentLine } from "../src/git/diff-comment";
import { Patch } from "../src/git/diff-view";
import { setLanguagePreference } from "../src/i18n";

vi.mock("../src/lib/use-can-hover", () => ({ useCanHover: () => true }));

beforeAll(async (): Promise<void> => {
  await setLanguagePreference("en");
});

afterAll(async (): Promise<void> => {
  await setLanguagePreference("auto");
});

const typeChange: GitDiff = {
  summary: {
    path: "link.txt",
    status: "T",
    oldMode: "100644",
    newMode: "120000",
    binary: false,
  },
  truncated: false,
  version: "mode-change",
  patch: `diff --git a/link.txt b/link.txt
deleted file mode 100644
index a52e282..0000000
--- a/link.txt
+++ /dev/null
@@ -1 +0,0 @@
-plain text
diff --git a/link.txt b/link.txt
new file mode 120000
index 0000000..4cbb553
--- /dev/null
+++ b/link.txt
@@ -0,0 +1 @@
+target.txt
\\ No newline at end of file
`,
};

const deleted: DiffCommentLine = {
  path: typeChange.summary.path,
  side: "old",
  change: { type: "delete", isDelete: true, lineNumber: 1, content: "plain text" },
};

const inserted: DiffCommentLine = {
  path: typeChange.summary.path,
  side: "new",
  change: { type: "insert", isInsert: true, lineNumber: 1, content: "target.txt" },
};

const comment: string = "Check this change.";

function renderTypeChange({
  viewType,
  selected,
}: {
  viewType: ViewType;
  selected?: DiffCommentLine;
}): string {
  return renderToStaticMarkup(
    createElement(Patch, {
      value: typeChange,
      committed: false,
      onSplitReady(): void {},
      fileRoot: createRef<HTMLDivElement>(),
      viewType,
      onOpenLine(): void {},
      openLineLabel: "Open file",
      comments: {
        selected,
        widget: selected && { line: selected, content: comment },
        button: null,
        chooseLine(): void {},
        openComment(): void {},
      },
    }),
  );
}

interface TypeChangeSelection {
  selected: DiffCommentLine;
  viewType: ViewType;
}

test.each<TypeChangeSelection>([
  { selected: deleted, viewType: "unified" },
  { selected: inserted, viewType: "unified" },
  { selected: deleted, viewType: "split" },
  { selected: inserted, viewType: "split" },
])(
  "only the $selected.change.type block owns the comment in $viewType view",
  ({ selected, viewType }: TypeChangeSelection): void => {
    const markup = renderTypeChange({ viewType, selected });
    const tables: string[] = markup.match(/<table\b.*?<\/table>/gs) ?? [];

    const highlighted: string[] = tables.filter((table: string) =>
      table.includes("diff-code-selected"),
    );

    expect(highlighted).toEqual([expect.stringContaining(selected.change.content)]);
    expect(tables.filter((table: string) => table.includes(comment))).toEqual(highlighted);
  },
);

test("both type change blocks announce the actual path", (): void => {
  const markup = renderTypeChange({ viewType: "unified" });

  expect(markup.match(/aria-label="Git diff: [^"]*"/g)).toEqual([
    'aria-label="Git diff: link.txt"',
    'aria-label="Git diff: link.txt"',
  ]);
});

test("a comment whose line disappeared keeps its draft outside the diff tables", (): void => {
  const selected: DiffCommentLine = {
    ...inserted,
    change: { ...inserted.change, content: "previous-target.txt" },
  };

  const markup = renderTypeChange({
    viewType: "unified",
    selected,
  });

  expect(markup).not.toContain("diff-code-selected");
  expect(markup.indexOf(comment)).toBeGreaterThan(markup.lastIndexOf("</table>"));
});
