import { createElement, Fragment, type ComponentProps, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, assert, expect, test, vi } from "vitest";
import type { GitComparison } from "@kiteline/shared/protocol";
import type { ReadOptions } from "../src/lib/read-controller";
import * as menu from "../src/components/ui/menu";
import { CompareView } from "../src/git/compare-view";
import { setLanguagePreference, type Language } from "../src/i18n";

const reading = vi.hoisted(() => {
  const value: { busy: boolean; comparison?: GitComparison } = { busy: true };

  return value;
});

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();

  return {
    ...react,
    useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  };
});

vi.mock("../src/devices/use-device-connection-status", () => ({
  useDeviceDisplayStates: () => () => ({ status: "online", text: "online" }),
}));

vi.mock("../src/git/use-repos", () => ({
  useRepoRead: (
    _repoId: string,
    _discovery: unknown,
    options: ReadOptions<{ comparison: GitComparison; pages: number }>,
  ) => {
    if (reading.comparison) {
      options.receive?.({ comparison: reading.comparison, pages: 1 });
    }

    return { busy: reading.busy };
  },
}));

afterEach(async (): Promise<void> => {
  vi.restoreAllMocks();
  reading.comparison = undefined;
  await setLanguagePreference("auto");
});

function renderComparison(): string {
  return renderToStaticMarkup(
    createElement(CompareView, {
      deviceId: "device",
      workspaceId: "workspace",
      repoId: "repository",
      active: true,
      visible: true,
      discovery: {
        found: () => true,
        register: () => {
          throw new Error("Mocked read registration");
        },
        update() {},
        forget() {},
        status: () => {
          throw new Error("Mocked status reading");
        },
      },
      resource: {},
      selection: {},
      onTarget() {},
    }),
  );
}

function comparisonMenuTrigger(markup: string): string {
  const trigger: string | undefined = markup
    .match(/<button\b[^>]*>/g)
    ?.find((button: string): boolean => button.includes(' aria-haspopup="menu"'));

  assert(trigger, "Expected the comparison menu trigger");

  return trigger;
}

// Static rendering omits the popup portal. Keep the real trigger and menu items.
function showMenuContent(): void {
  vi.spyOn(menu, "MenuContent").mockImplementation(
    ({ children }: ComponentProps<typeof menu.MenuContent>): ReactElement =>
      createElement(Fragment, null, children),
  );
}

test("a first comparison read shows reading while no result is available", async () => {
  await setLanguagePreference("en");
  expect(renderComparison()).toContain("Reading");
});

interface ComparisonRefresh {
  files: GitComparison["files"];
  expected: string;
}

test.each<ComparisonRefresh>([
  { files: [], expected: "No file changes" },
  { files: [{ status: "M", path: "application.ts" }], expected: "application.ts" },
])(
  "any refresh with an existing comparison keeps its result ($expected)",
  async ({ files, expected }: ComparisonRefresh): Promise<void> => {
    await setLanguagePreference("en");

    reading.comparison = {
      baseRef: "refs/remotes/origin/main",
      mergeBaseOid: "a".repeat(40),
      bases: [{ ref: "refs/remotes/origin/main", name: "origin/main" }],
      basesTruncated: false,
      files,
      listToken: "comparison-list",
    };

    const markup: string = renderComparison();

    expect(markup).toContain(expected);
    expect(markup).not.toContain("Reading");
    expect(comparisonMenuTrigger(markup)).not.toContain(' disabled=""');
    expect(markup).not.toContain("Only some branches are shown");
    showMenuContent();
    expect(renderComparison()).not.toContain("Only some branches are shown");
  },
);

test("an empty menu with nothing omitted cannot be opened", async (): Promise<void> => {
  await setLanguagePreference("en");
  reading.comparison = { bases: [], basesTruncated: false, files: [] };

  const markup: string = renderComparison();

  expect(markup).toContain("No default base found");
  expect(comparisonMenuTrigger(markup)).toContain(' disabled=""');
});

interface ComparisonMenuText {
  language: Language;
  partial: string;
  empty: string;
}

const menuText: ComparisonMenuText[] = [
  {
    language: "en",
    partial: "Only some branches are shown. Unlisted branches cannot be selected here.",
    empty: "No branches are listed, so you cannot select a base here.",
  },
  {
    language: "zh-CN",
    partial: "仅显示部分分支，未列出的分支无法在这里选择。",
    empty: "未列出任何分支，无法在这里选择基准。",
  },
];

test.each(menuText)(
  "only the open comparison menu explains omitted branches in $language",
  async ({ language, partial }: ComparisonMenuText): Promise<void> => {
    await setLanguagePreference(language);

    reading.comparison = {
      baseRef: "refs/remotes/origin/main",
      mergeBaseOid: "a".repeat(40),
      bases: [{ ref: "refs/remotes/origin/main", name: "origin/main" }],
      basesTruncated: true,
      files: [{ path: "application.ts", status: "M" }],
    };

    const markup: string = renderComparison();

    expect(markup).toContain("application.ts");
    expect(markup).not.toContain(partial);
    showMenuContent();
    expect(renderComparison()).toContain(partial);
  },
);

test.each(menuText)(
  "a menu that omitted all branches explains why no base can be selected in $language",
  async ({ language, partial, empty }: ComparisonMenuText): Promise<void> => {
    await setLanguagePreference(language);
    reading.comparison = { bases: [], basesTruncated: true, files: [] };

    const closed: string = renderComparison();

    expect(comparisonMenuTrigger(closed)).not.toContain(' disabled=""');
    expect(closed).not.toContain(empty);
    showMenuContent();

    const open: string = renderComparison();

    expect(open).toContain(empty);
    expect(open).not.toContain(partial);
  },
);
