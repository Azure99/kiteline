import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { isGitChangeOnSide, type GitEntry, type GitStatus } from "@kiteline/shared/protocol";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { ChangeSection } from "../src/git/change-section";
import {
  indexChanges,
  reconcileSelection,
  selectionOf,
  withoutSelection,
} from "../src/git/selection";

const entry: GitEntry = {
  path: "new",
  oldPath: "old",
  types: { head: "file", index: "file", worktree: "file" },
  indexStatus: "R",
  worktreeStatus: "M",
  stageToken: "worktree",
  unstageToken: "rename",
  conflict: false,
};

const initial: GitStatus = {
  head: { symbolicRef: "refs/heads/main", oid: "a" },
  entries: [entry],
  offset: 0,
  totalCount: 1,
  listToken: "list",
  stagedCount: 1,
  hasConflicts: false,
  indexToken: "index",
  truncated: false,
};

test("same-branch commits preserve a remaining worktree selection but remove staged rename selection", () => {
  const worktree = selectionOf(entry, "worktree");
  const staged = selectionOf(entry, "staged");

  const after: GitStatus = {
    ...initial,
    head: { ...initial.head, oid: "b" },
    entries: [{ ...entry, oldPath: undefined, indexStatus: "." }],
    stagedCount: 0,
  };

  expect(reconcileSelection([worktree, staged], initial, after)).toEqual([worktree]);

  expect(
    reconcileSelection([worktree], initial, {
      ...after,
      head: { symbolicRef: "refs/heads/other", oid: "a" },
    }),
  ).toEqual([]);

  expect(reconcileSelection([worktree], initial, { ...after, offset: 500 })).toEqual([]);
});

test("restaging part of a selection clears both sides of that file only", () => {
  const file = { ...entry, path: "refund.json", indexStatus: "M", oldPath: undefined };
  const other = { ...file, path: "terms.md", stageToken: "terms" };
  const retained = selectionOf(other, "worktree");
  const selected = [selectionOf(file, "worktree"), selectionOf(file, "staged"), retained];
  const replaced = { ...file, stageToken: "changed-base", unstageToken: "new-draft" };

  expect(
    reconcileSelection(
      selected,
      { ...initial, entries: [file, other] },
      {
        ...initial,
        entries: [replaced, other],
      },
    ),
  ).toEqual([retained]);
});

test("reading or changing files inside a submodule does not clear its staged pointer selection", () => {
  const item: GitEntry = {
    path: "module",
    types: { head: "gitlink", index: "gitlink", worktree: "gitlink" },
    indexStatus: "M",
    worktreeStatus: ".",
    unstageToken: "staged-pointer",
    conflict: false,
    submodule: { commitChanged: false, trackedDirty: false, untrackedDirty: false },
  };

  const first = { ...initial, entries: [item] };
  const selected = selectionOf(item, "staged");

  const changed = {
    ...first,
    entries: [
      { ...item, worktreeStatus: "M", submodule: { ...item.submodule!, trackedDirty: true } },
    ],
  };

  expect(reconcileSelection([selected], first, changed)).toEqual([selected]);
});

test("successful consumption removes only the captured path, side and signature", () => {
  const worktree = selectionOf(entry, "worktree");
  const staged = selectionOf(entry, "staged");
  const changed = selectionOf({ ...entry, stageToken: "restaged" }, "worktree");
  const unrelated = selectionOf({ ...entry, path: "another" }, "worktree");

  expect(withoutSelection([worktree, staged, changed, unrelated], [worktree])).toEqual([
    staged,
    changed,
    unrelated,
  ]);
});

test("default index paths include both rename ends only on the staged side", () => {
  const renamed = { ...entry, path: "new" };

  expect(indexChanges([renamed], "staged")).toEqual({ new: "rename", old: "rename" });
  expect(indexChanges([renamed], "worktree")).toEqual({ new: "worktree" });
  expect(indexChanges([{ ...renamed, conflict: true }], "conflict")).toEqual({ new: "worktree" });
  expect(indexChanges([{ ...renamed, indexStatus: "C" }], "staged")).toEqual({ new: "rename" });
  expect(indexChanges([{ ...renamed, oldPath: undefined }], "staged")).toEqual({ new: "rename" });
});

test("intent-to-add stays in worktree and conflicts stay outside the ordinary change sections", () => {
  const intent = { ...entry, indexStatus: ".", worktreeStatus: "A", oldPath: undefined };

  expect(isGitChangeOnSide(intent, "worktree")).toBe(true);
  expect(isGitChangeOnSide(intent, "staged")).toBe(false);
  expect(isGitChangeOnSide(intent, "conflict")).toBe(false);

  const conflict = { ...entry, indexStatus: "U", worktreeStatus: "U", conflict: true };

  expect(isGitChangeOnSide(conflict, "conflict")).toBe(true);
  expect(isGitChangeOnSide(conflict, "staged")).toBe(false);
  expect(isGitChangeOnSide(conflict, "worktree")).toBe(false);
});

test.each([
  { hover: true, selecting: false, mode: "desktop", pressed: ["cart.ts"] },
  { hover: false, selecting: false, mode: "touch", pressed: [] },
  { hover: false, selecting: true, mode: "touch selection", pressed: ["cart.ts"] },
])(
  "the current review file is independent of the $mode selection",
  ({ hover, selecting, pressed }): void => {
    const cart: GitEntry = { ...entry, indexStatus: ".", oldPath: undefined, path: "cart.ts" };
    const price: GitEntry = { ...cart, path: "price.ts" };
    const entries: GitEntry[] = [cart, price];

    const markup: string = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(ChangeSection, {
          status: { ...initial, entries, totalCount: entries.length, stagedCount: 0 },
          side: "worktree",
          selected: [selectionOf(cart, "worktree")],
          activeDiff: {
            repoId: "shop",
            target: { side: "worktree" },
            file: { path: "price.ts", status: "M" },
          },
          selecting,
          hover,
          disabled: false,
          hasUnsavedDraft: () => false,
          onSelect() {},
          onCancel() {},
          onStartSelection() {},
          onFile() {},
          onTarget() {},
          onIndex() {},
          onDiscard() {},
        }),
      ),
    );

    const buttons: string[] = markup.match(/<button\b[^>]*>/g) ?? [];

    function buttonsWith(attribute: "aria-current" | "aria-pressed"): string[] {
      return buttons.filter((button) => button.includes(`${attribute}="true"`));
    }

    expect(buttonsWith("aria-current")).toEqual([expect.stringContaining("price.ts")]);

    expect(buttonsWith("aria-pressed")).toEqual(
      pressed.map((path) => expect.stringContaining(path)),
    );
  },
);
