import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test } from "vitest";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { DiffTarget } from "../src/workspace/pages";
import { setLanguagePreference, type Language } from "../src/i18n";
import { diffPage, filePage, openPage, type WorkPagesState } from "../src/workspace/pages";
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
    replaceReview() {},
    openRevision() {},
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
  commit: string;
  files: string;
  close: string;
}[] = [
  {
    language: "en",
    worktree: "Worktree",
    staged: "Index",
    commit: "Commit",
    files: "Files",
    close: "Close",
  },
  {
    language: "zh-CN",
    worktree: "工作树",
    staged: "暂存区",
    commit: "提交",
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
      { target: { side: "worktree" }, source: labels.worktree },
      {
        target: { side: "compare", baseRef: "refs/heads/main", baseOid: commitOid },
        source: `main → ${labels.worktree}`,
      },
      {
        target: { side: "compare", baseRef: "refs/heads/release", baseOid: commitOid },
        source: `release → ${labels.worktree}`,
      },
      { target: { side: "staged" }, source: labels.staged },
      {
        target: { side: "commit", commitOid },
        source: `${labels.commit} 6e8b0811`,
      },
      {
        target: { side: "commit", commitOid, parentOid },
        source: `${labels.commit} 6e8b0811 ← b9b5a92d`,
      },
    ];

    let state: WorkPagesState = { items: [] };

    for (const { target } of comparisons) {
      state = openPage(
        state,
        {
          ...diffPage("repository", target),
          repoPath: "project",
        },
        { newTab: true },
      );
    }

    state = openPage(state, filePage(path));
    const markup = renderWorkPages(state);
    const titles = comparisons.map(({ source }) => `project · ${source}`);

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

    expect(tabs.map((tab) => tab.text)).toEqual([
      ...comparisons.map(({ source }) => source),
      "application.ts",
    ]);

    const closeButtons = buttons.filter((button) => button.title === undefined);

    expect(closeButtons.map((button) => button.label)).toEqual(
      titles.map((title) => `${labels.close} ${title}`),
    );
  },
);
