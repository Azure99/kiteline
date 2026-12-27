import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import type { GitComparison, GitDiffFile } from "@kiteline/shared/protocol";
import type { ReadOptions } from "../src/lib/read-controller";
import { CompareView } from "../src/git/compare-view";
import { setLanguagePreference, type Language } from "../src/i18n";

const reading = vi.hoisted((): { comparison?: GitComparison } => ({}));

vi.mock("../src/git/use-repos", () => ({
  useRepoRead: (_repoId: string, _discovery: unknown, options: ReadOptions<GitComparison>) => {
    const comparison = reading.comparison;

    if (comparison) {
      delete reading.comparison;
      options.receive?.(comparison);
    }

    return { busy: true };
  },
}));

afterEach(async () => {
  await setLanguagePreference("auto");
});

const base = { ref: "refs/remotes/origin/main", name: "origin/main" };
const baseOid = "a".repeat(40);

function renderComparison(comparison?: GitComparison, files?: GitDiffFile[]): string {
  reading.comparison = comparison;

  return renderToStaticMarkup(
    createElement(CompareView, {
      deviceId: "device",
      workspaceId: "workspace",
      repoId: "repository",
      active: true,
      discovery: {
        found: () => true,
        register: () => {
          throw new Error("Unexpected read registration");
        },
        update() {},
        forget() {},
        status: () => {
          throw new Error("Unexpected status reading");
        },
      },
      resource: {},
      selection: {},
      activeDiff: files && {
        repoId: "repository",
        target: { side: "compare", baseOid, baseRef: base.ref },
        files,
      },
      onSelect() {},
      onTarget() {},
    }),
  );
}

test("a first comparison read reports progress before choices arrive", async () => {
  await setLanguagePreference("en");
  expect(renderComparison()).toContain("Reading");
});

test.each<{ files: GitDiffFile[]; expected: string }>([
  { files: [], expected: "No file changes" },
  { files: [{ status: "M", path: "application.ts" }], expected: "application.ts" },
])("refreshing choices keeps the open comparison ($expected)", async ({ files, expected }) => {
  await setLanguagePreference("en");

  const markup = renderComparison({ bases: [base], basesTruncated: false }, files);

  expect(markup).toContain(expected);
  expect(markup).toContain("origin/main");
  expect(markup).not.toContain("Reading");
  expect(markup).not.toContain("Only some branches are shown");
});

test("specific commits can be chosen even when the repository has no listed branches", async () => {
  await setLanguagePreference("en");

  const markup = renderComparison({ bases: [], basesTruncated: false });

  expect(markup).toContain("Specific commit");
  expect(markup).toContain("Choose base");
  expect(markup).not.toContain("Only some branches are shown");
});

test.each<{ language: Language; partial: string; empty: string }>([
  {
    language: "en",
    partial: "Only some branches are shown.",
    empty: "No branches are listed.",
  },
  {
    language: "zh-CN",
    partial: "仅显示部分分支",
    empty: "没有列出分支",
  },
])(
  "the branch limit distinguishes a partial list and an empty list in $language",
  async ({ language, partial, empty }) => {
    await setLanguagePreference(language);

    const partialList = renderComparison({ bases: [base], basesTruncated: true });
    const omittedList = renderComparison({ bases: [], basesTruncated: true });

    expect(partialList).toContain(partial);
    expect(partialList).not.toContain(empty);
    expect(omittedList).toContain(empty);
    expect(omittedList).not.toContain(partial);
  },
);
