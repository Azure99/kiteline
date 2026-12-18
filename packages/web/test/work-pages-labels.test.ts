import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test } from "vitest";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { DiffTarget } from "../src/git/diff-view";
import { setLanguagePreference, type Language } from "../src/i18n";
import { diffPageId, filePage, openPage, type WorkPagesState } from "../src/workspace/pages";
import { WorkPages } from "../src/workspace/work-pages";

afterEach(async () => {
  await setLanguagePreference("auto");
});

function renderWorkPages(state: WorkPagesState): string {
  const pages: ComponentProps<typeof WorkPages>["pages"] = {
    ...state,
    activePage: state.items.find((page) => page.id === state.active),
    closingComment: undefined,
    draftFor: () => undefined,
    select() {},
    close() {},
    openDiff() {},
    resolvePath() {},
    cancelCommentClose() {},
    discardCommentAndClose() {},
  };

  return renderToStaticMarkup(
    createElement(TooltipProvider, null, createElement(WorkPages, { pages })),
  );
}

const languages: {
  language: Language;
  worktree: string;
  staged: string;
  compareMain: string;
  compareRelease: string;
  files: string;
  close: string;
}[] = [
  {
    language: "en",
    worktree: "Worktree",
    staged: "Index",
    compareMain: "vs main",
    compareRelease: "vs release",
    files: "Files",
    close: "Close",
  },
  {
    language: "zh-CN",
    worktree: "工作树",
    staged: "暂存区",
    compareMain: "相对 main",
    compareRelease: "相对 release",
    files: "文件",
    close: "关闭",
  },
];

test.each(languages)(
  "work pages name coexisting comparison sources in $language",
  async (labels) => {
    await setLanguagePreference(labels.language);
    const path = "src/application.ts";
    const commitOid = "6e8b08118d14ca2da64d601c7930dd621aa3f542";
    const parentOid = "b9b5a92d901dac8d63923cdceb7fb0af3b416487";

    const comparisons: { target: DiffTarget; source: string }[] = [
      { target: { side: "worktree", path }, source: labels.worktree },
      {
        target: { side: "compare", path, baseRef: "refs/heads/main", baseName: "main" },
        source: labels.compareMain,
      },
      {
        target: { side: "compare", path, baseRef: "refs/heads/release", baseName: "release" },
        source: labels.compareRelease,
      },
      { target: { side: "staged", path }, source: labels.staged },
      {
        target: { side: "commit", path, commitOid },
        source: "6e8b0811",
      },
      {
        target: { side: "commit", path, commitOid, parentOid },
        source: "6e8b0811 ← b9b5a92d",
      },
    ];

    let state: WorkPagesState = { items: [] };

    for (const { target } of comparisons) {
      state = openPage(state, {
        kind: "diff",
        id: diffPageId("repository", target),
        repoId: "repository",
        repoPath: "project",
        target,
      });
    }

    state = openPage(state, filePage(path));
    const markup = renderWorkPages(state);
    const titles = comparisons.map(({ source }) => `project/${path} · ${source}`);

    titles.push(`${path} · ${labels.files}`);

    const buttons = Array.from(markup.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g), (match) => {
      const button = match[0];
      const openingTag = button.slice(0, button.indexOf(">") + 1);

      return {
        title: openingTag.match(/(?<= title=")[^"]*(?=")/g)?.[0],
        label: openingTag.match(/(?<= aria-label=")[^"]*(?=")/g)?.[0],
        text: button.replace(/<[^>]*>/g, ""),
      };
    });

    const tabs = buttons.filter((button) => button.title !== undefined);

    expect(tabs.map((tab) => tab.title)).toEqual(titles);
    expect(tabs.map((tab) => tab.label)).toEqual(titles);
    expect(tabs.map((tab) => tab.text)).toEqual(titles.map(() => "application.ts"));
    const closeButtons = buttons.filter((button) => button.title === undefined);

    expect(closeButtons.map((button) => button.label)).toEqual(
      titles.map((title) => `${labels.close} ${title}`),
    );
  },
);
