import { expect, test } from "vitest";
import type { Entry, FileListing } from "@kiteline/shared/protocol";
import {
  reconcileFileSelection,
  topLevelSelection,
  type SelectedEntry,
} from "../src/files/selection";

function entry(path: string, kind: Entry["kind"] = "file"): SelectedEntry {
  return { path, name: path.split("/").at(-1)!, kind, version: "listed" };
}

function directory(path: string, items: Entry[]): FileListing {
  return { path, resolvedPath: `/project/${path}`, entries: { items, truncated: false } };
}

function select(...entries: SelectedEntry[]): Map<string, SelectedEntry> {
  return new Map(entries.map((entry) => [entry.path, entry]));
}

test("only selected directories subsume later or earlier descendants", () => {
  const folder = entry("notes", "directory");
  const link = entry("archive", "symlink");
  const external = entry("archive/draft");
  const other = entry("notes-two/draft");

  expect(
    topLevelSelection([entry("notes/a"), link, folder, entry("notes/b"), external, other]),
  ).toEqual([link, folder, external, other]);
});

test("a complete refreshed directory removes deleted selections and keeps remaining files", () => {
  const beta = entry("notes/beta.txt");

  const next = reconcileFileSelection(
    select(entry("notes/alpha.txt"), beta),
    directory("notes", [beta]),
  );

  expect([...next.values()]).toEqual([beta]);
});

test("a removed directory clears its selected descendants", () => {
  const other = entry("other.txt");

  const next = reconcileFileSelection(
    select(entry("notes", "directory"), entry("notes/alpha.txt"), other),
    directory(".", [other]),
  );

  expect([...next.values()]).toEqual([other]);
});

test("pagination retains selected source objects outside the refreshed loaded window", () => {
  const alpha = entry("notes/alpha.txt");
  const beta = entry("notes/beta.txt");
  const listing = directory("notes", [beta]);

  for (const entries of [
    { ...listing.entries, truncated: true, nextCursor: "next-page" },
    { ...listing.entries, truncated: true },
  ]) {
    const next = reconcileFileSelection(select(alpha, beta), { ...listing, entries });

    expect(next.size).toBe(2);
    expect([...next.values()]).toEqual([alpha, beta]);
  }
});

test("a partial refresh retains the chosen file versions, even after an edit", () => {
  const before = entry("notes/alpha.txt");
  const after = { ...before, version: "replaced" };
  const beta = entry("notes/beta.txt");
  const listing = directory("notes", [after]);

  listing.entries.truncated = true;
  listing.entries.nextCursor = "next-page";

  expect([...reconcileFileSelection(select(before, beta), listing).values()]).toEqual([
    before,
    beta,
  ]);
});

test("a directory refresh preserves its selected parent and sources in other directories", () => {
  const selected = select(
    entry("notes", "directory"),
    entry("notes/alpha.txt"),
    entry("notes-two/beta.txt"),
  );

  const next = reconcileFileSelection(selected, directory("notes", [entry("notes/alpha.txt")]));

  expect([...next.values()]).toEqual([...selected.values()]);
});

test("a directory replaced by a file no longer retains selected descendants", () => {
  const replacement = { ...entry("notes"), version: "new file" };

  const next = reconcileFileSelection(
    select(entry("notes", "directory"), entry("notes/alpha.txt")),
    directory(".", [replacement]),
  );

  expect([...next.values()]).toEqual([]);
});

test("an incomplete root keeps selections beneath top-level directories outside its loaded window", () => {
  const selected = select(entry("unloaded/deep/file.txt"));
  const listing = directory(".", [entry("loaded", "directory")]);

  listing.entries.truncated = true;
  expect(reconcileFileSelection(selected, listing)).toBe(selected);
});
