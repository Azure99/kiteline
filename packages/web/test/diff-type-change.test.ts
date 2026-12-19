import { createElement, type EffectCallback } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ViewType } from "react-diff-view";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import type { GitDiff } from "@kiteline/shared/protocol";
import type { DiffCommentLine } from "../src/git/diff-comment";
import { Patch } from "../src/git/diff-view";
import { setLanguagePreference } from "../src/i18n";

// Static rendering skips layout effects. Run them to observe writes to the shared anchor.
vi.mock(
  "react",
  async (
    importOriginal: () => Promise<typeof import("react")>,
  ): Promise<typeof import("react")> => ({
    ...(await importOriginal()),
    useLayoutEffect(effect: EffectCallback): void {
      effect();
    },
  }),
);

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

interface RenderedTypeChange {
  markup: string;
  anchorUpdates: number;
}

function renderTypeChange({
  viewType,
  selected,
}: {
  viewType: ViewType;
  selected?: DiffCommentLine;
}): RenderedTypeChange {
  let anchorUpdates: number = 0;

  const markup: string = renderToStaticMarkup(
    createElement(Patch, {
      value: typeChange,
      viewType,
      onReady(): void {},
      comments: {
        selected,
        updateAnchor(): void {
          anchorUpdates += 1;
        },
        widget: selected && { line: selected, content: comment },
        button: null,
        chooseLine(): void {},
        clearSelection(): void {},
        openComment(): void {},
      },
    }),
  );

  return { markup, anchorUpdates };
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
  "only the $selected.change.type block owns the comment and its anchor in $viewType view",
  ({ selected, viewType }: TypeChangeSelection): void => {
    const { markup, anchorUpdates }: RenderedTypeChange = renderTypeChange({ viewType, selected });
    const tables: string[] = markup.match(/<table\b.*?<\/table>/gs) ?? [];

    const highlighted: string[] = tables.filter((table: string) =>
      table.includes("diff-code-selected"),
    );

    expect(highlighted).toEqual([expect.stringContaining(selected.change.content)]);
    expect(tables.filter((table: string) => table.includes(comment))).toEqual(highlighted);
    expect(anchorUpdates).toBe(1);
  },
);

test("both type change blocks announce the actual path", (): void => {
  const { markup }: RenderedTypeChange = renderTypeChange({ viewType: "unified" });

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

  const { markup, anchorUpdates }: RenderedTypeChange = renderTypeChange({
    viewType: "unified",
    selected,
  });

  expect(markup).not.toContain("diff-code-selected");
  expect(markup.indexOf(comment)).toBeGreaterThan(markup.lastIndexOf("</table>"));
  expect(anchorUpdates).toBe(1);
});
