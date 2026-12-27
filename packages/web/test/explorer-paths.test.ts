import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { Entry } from "@kiteline/shared/protocol";
import { FileExplorer, explorerRows, type FileExplorerActions } from "../src/files/explorer";
import type { DirectoryPage } from "../src/files/directory-pages";

const directory = (path: string): Entry => ({
  path,
  name: path.split("/").at(-1)!,
  kind: "directory",
});

const listing = (path: string, entries: Entry[]): DirectoryPage => ({
  busy: false,
  listing: {
    path,
    resolvedPath: `/workspace/${path}`,
    entries: { items: entries, truncated: false },
  },
});

const pages = {
  empty: listing("empty", []),
  ".": listing(".", [directory("A")]),
  A: listing("A", [directory("A/B")]),
  "A/B": listing("A/B", [{ path: "A/B/file.txt", name: "file.txt", kind: "file" }]),
};

const actions: FileExplorerActions = {
  savingWithin: () => false,
  openFolder() {},
  openFile() {},
  selection: {
    row(entry) {
      return {
        "data-select-path": entry.path,
        "aria-pressed": false,
        onClick() {},
        onKeyDown() {},
      };
    },
    targets: (entry) => [entry],
    toggle() {},
  },
  startSelection() {},
  rename() {},
  upload() {},
  newDirectory() {},
  operate() {},
  download() {},
  loadMore() {},
  details() {},
};

interface RenderOptions {
  mobile?: boolean;
  path?: string;
  active?: boolean;
}

const desktopOptions = { mobile: false };
const mobileOptions = { mobile: true };

function render(
  expanded: Set<string>,
  { mobile = false, path = ".", active = true }: RenderOptions = {},
): string {
  return renderToStaticMarkup(
    createElement(FileExplorer, {
      path,
      active,
      pages,
      expanded,
      mobile,
      actions,
      selected: new Map(),
      hover: !mobile,
      selectedCount: 0,
      selecting: false,
      disabled: false,
    }),
  );
}

test("collapsing a parent stops reading its remembered descendants until they are rendered again", () => {
  const expanded = new Set([".", "A", "A/B"]);

  expect(explorerRows(".", pages, expanded, desktopOptions.mobile).directories).toEqual([
    ".",
    "A",
    "A/B",
  ]);

  expect(render(expanded)).toContain('data-entry-path="A/B/file.txt"');
  expanded.delete("A");
  expect(explorerRows(".", pages, expanded, desktopOptions.mobile).directories).toEqual(["."]);
  expect(render(expanded)).not.toContain('data-entry-path="A/B"');
  expect(expanded.has("A/B")).toBe(true);
  expanded.add("A");

  expect(explorerRows(".", pages, expanded, desktopOptions.mobile).directories).toEqual([
    ".",
    "A",
    "A/B",
  ]);

  expect(render(expanded)).toContain('data-entry-path="A/B/file.txt"');
});

test("mobile and reveal roots always include their displayed directory", () => {
  const expanded = new Set([".", "A", "A/B"]);

  expect(explorerRows(".", {}, expanded, mobileOptions.mobile).directories).toEqual(["."]);
  expect(explorerRows(".", {}, expanded, desktopOptions.mobile).directories).toEqual(["."]);
  expect(explorerRows("A/B", pages, expanded, mobileOptions.mobile).directories).toEqual(["A/B"]);

  expect(render(expanded, { mobile: true, path: "A/B" })).toContain(
    'data-entry-path="A/B/file.txt"',
  );
});

test("an expanded directory outside the current loaded window is not rendered or enabled", () => {
  const expanded = new Set([".", "missing"]);

  expect(explorerRows(".", pages, expanded, desktopOptions.mobile).directories).toEqual(["."]);
  expect(render(expanded)).not.toContain('data-entry-path="missing"');
});

test("only an active unread page exposes loading while a loaded empty page is idle", () => {
  const unread = render(new Set(), { path: "unread" });

  expect(unread).toContain('aria-busy="true"');
  expect(unread).toContain('role="status"');
  const inactive = render(new Set(), { path: "unread", active: false });

  expect(inactive).toContain('aria-busy="false"');
  expect(inactive).not.toContain('role="status"');
  const empty = render(new Set(), { path: "empty" });

  expect(empty).toContain('aria-busy="false"');
  expect(empty).not.toContain('role="status"');
});
