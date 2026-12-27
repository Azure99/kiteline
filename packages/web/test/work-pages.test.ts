import { expect, test } from "vitest";
import {
  closePage,
  diffPage,
  reviewPositionKey,
  filePage,
  openPage,
  requestClosePage,
  reviewQuery,
  reviewFromQuery,
  revisionPage,
  type DiffPage,
  type FilePage,
  type WorkPage,
  type WorkPagesState,
} from "../src/workspace/pages";
import type { GitDiffFile } from "@kiteline/shared/protocol";
import { reviewSnapshot, type ReviewSnapshot } from "../src/git/review";
import { WorkspaceMemories } from "../src/workspace/memory";
import type { EditingDiffComment } from "../src/git/diff-comment";
import { TextDraft } from "../src/lib/text-draft";

const file = (path: string): FilePage => ({ kind: "file", id: `file:${path}`, path });

const diff: WorkPage = {
  kind: "diff",
  id: "diff",
  position: { offset: 0 },
  repoId: "repo",
  repoPath: ".",
  target: { side: "worktree" },
};

function unfinishedComment(): EditingDiffComment {
  return {
    sectionKey: "tracked:a.txt",
    line: {
      path: "a.txt",
      side: "new",
      change: { type: "insert", isInsert: true, lineNumber: 2, content: "new line" },
    },
    reference: {
      path: "a.txt",
      source: { side: "worktree" },
      change: { type: "insert", isInsert: true, lineNumber: 2, content: "new line" },
    },
    draft: new TextDraft({ text: "Keep the original reference while reviewing." }),
  };
}

test("unadded comments survive tab changes, reopening and leaving the workspace in this page", () => {
  const memories = new WorkspaceMemories();
  const target = { deviceId: "device", workspaceId: "workspace" };
  const memory = memories.forTarget(target);
  const comment = unfinishedComment();
  const page: DiffPage = { ...diff, kind: "diff", comment };
  let pages = openPage({ items: [] }, page);

  comment.draft.setText("Check this condition before merging.");
  pages = openPage(pages, file("b.txt"));
  memory.pages = pages;
  memories.forTarget({ ...target, workspaceId: "another-workspace" });
  expect(memories.hasUnfinishedComments()).toBe(true);
  const retained = memories.forTarget(target).pages!;

  pages = openPage(retained, { ...diff });
  const reopened = pages.items.find((item) => item.id === diff.id);

  if (reopened?.kind !== "diff") {
    throw new Error("Expected to reopen the worktree review");
  }

  expect(reopened.comment?.reference).toEqual(comment.reference);
  expect(reopened.comment?.draft.snapshot().text).toBe("Check this condition before merging.");
  expect(pages.active).toBe(diff.id);

  expect(new WorkspaceMemories().forTarget(target).pages).toBeUndefined();
  memories.clear();
  expect(memories.forTarget(target).pages).toBeUndefined();
});

test("closing an unadded comment waits for confirmation and cancellation preserves its page", () => {
  const comment = unfinishedComment();
  const original = openPage({ items: [] }, { ...diff, kind: "diff", comment });
  const requested = requestClosePage(original, diff.id);

  expect(requested.items).toBe(original.items);
  expect(requested.active).toBe(diff.id);
  expect(requested.closingComment).toBe(diff.id);

  const cancelled = { ...requested, closingComment: undefined };

  expect(cancelled.items).toEqual(original.items);
  const discarded = closePage(requestClosePage(cancelled, diff.id), diff.id);

  expect(discarded.items).toEqual([]);
  expect(discarded.closingComment).toBeUndefined();
});

test("an empty or successfully added comment closes without confirmation", () => {
  const comment = unfinishedComment();
  const empty = openPage({ items: [] }, { ...diff, kind: "diff", comment });

  comment.draft.setText("");
  expect(requestClosePage(empty, diff.id).items).toEqual([]);
  const added = openPage({ items: [] }, { ...diff, kind: "diff", comment: undefined });

  expect(requestClosePage(added, diff.id).items).toEqual([]);
});

test("leaving a revision checks the current text, including edits after the page opened", () => {
  const memories = new WorkspaceMemories();
  const memory = memories.forTarget({ deviceId: "device", workspaceId: "workspace" });
  const draft = new TextDraft({ text: "" });
  const page = revisionPage("repo", "first", "a.txt");

  page.comment = { line: 2, quote: "new line", draft };
  memory.pages = openPage({ items: [] }, page);
  expect(memories.hasUnfinishedComments()).toBe(false);

  draft.setText("Keep the original wording.");
  expect(memories.hasUnfinishedComments()).toBe(true);
  expect(requestClosePage(memory.pages, page.id).closingComment).toBe(page.id);

  draft.setText("");
  expect(memories.hasUnfinishedComments()).toBe(false);
  expect(requestClosePage(memory.pages, page.id).items).toEqual([]);
});

test("opening files and comparison pages retains every page", () => {
  let pages: WorkPagesState = { items: [] };

  pages = openPage(pages, file("a.txt"));
  pages = openPage(pages, file("b.txt"));
  pages = openPage(pages, diff);
  expect(pages.items.map((page) => page.id)).toEqual(["file:a.txt", "file:b.txt", "diff"]);
  expect(pages.active).toBe("diff");
});

test("returning to an existing page activates it without duplicating or replacing pages", () => {
  let pages = openPage({ items: [] }, file("a.txt"));

  pages = openPage(pages, diff);
  pages = openPage(pages, file("a.txt"));
  expect(pages.items.map((page) => page.id)).toEqual(["file:a.txt", "diff"]);
  expect(pages.active).toBe("file:a.txt");
});

test("scrolling to another file keeps the same diff and unfinished comment", () => {
  const comment = unfinishedComment();
  const position = { file: { path: "a.txt", status: "M" }, offset: 95 };
  const next = { file: { path: "b.txt", status: "M" }, offset: 0 };
  const files: GitDiffFile[] = [position.file, next.file];

  const review: ReviewSnapshot = reviewSnapshot({
    files,
    totalCount: files.length,
    listToken: "before",
  });

  let pages: WorkPagesState = openPage({ items: [] }, { ...diff, comment, position, review });

  pages = openPage(pages, { ...diff });
  expect(pages.items).toMatchObject([{ ...diff, comment, position }]);

  pages = openPage(pages, { ...diff }, { file: next.file });
  expect(pages.items).toMatchObject([{ ...diff, comment, position: next }]);
});

test("opening another commit replaces a clean review but never an unfinished comment", () => {
  const comment = unfinishedComment();

  const first: DiffPage = {
    ...diff,
    kind: "diff",
    id: "first",
    target: { side: "commit", commitOid: "first" },
  };

  const next: DiffPage = {
    ...first,
    id: "next",
    target: { side: "commit", commitOid: "next" },
  };

  const clean = openPage({ items: [] }, first);
  const editing = openPage({ items: [] }, { ...first, comment });

  expect(openPage(clean, next).items).toEqual([next]);
  expect(openPage(clean, next, { newTab: true }).items).toEqual([first, next]);
  expect(openPage(editing, next).items).toEqual([{ ...first, comment }, next]);

  comment.draft.setText("");
  expect(openPage(editing, next).items).toEqual([next]);
});

test("closing chooses the adjacent mixed page and background close preserves selection", () => {
  const original: WorkPagesState = { items: [file("a.txt"), diff, file("b.txt")], active: "diff" };

  expect(closePage(original, "file:a.txt").active).toBe("diff");
  const next = closePage(original, "diff");

  expect(next.active).toBe("file:b.txt");
  const last = closePage(next, "file:b.txt");

  expect(last.active).toBe("file:a.txt");
  expect(closePage(last, "file:a.txt").active).toBeUndefined();
});

test("loading and renaming a draft preserve its tab identity", () => {
  let pages = openPage({ items: [] }, file("a.txt"));

  pages = openPage(pages, { kind: "file", id: "draft:d", path: "a.txt", draftId: "d" });
  pages = openPage(pages, { kind: "file", id: "draft:d", path: "renamed.txt", draftId: "d" });

  expect(pages.items).toEqual([
    { kind: "file", id: "file:a.txt", path: "renamed.txt", draftId: "d" },
  ]);

  expect(pages.active).toBe("file:a.txt");
});

test("a closed draft URL cannot replace a later draft's retained path page", () => {
  const first = filePage("a.txt");
  let pages = openPage({ items: [] }, first);

  pages = openPage(pages, filePage("a.txt", "closed"));
  expect(pages.active).toBe(first.id);
  pages = closePage(pages, pages.active!);
  const second = filePage("a.txt");

  pages = openPage(pages, second);
  pages = openPage(pages, filePage("a.txt", "later"));
  const later = pages.items[0]!;

  expect(later).toMatchObject({ id: second.id, draftId: "later" });

  const stale = filePage("a.txt", "closed");

  pages = openPage(pages, stale);
  expect(pages.items).toEqual([later, stale]);
  expect(pages.active).toBe(stale.id);
  pages = closePage(pages, stale.id);
  expect(pages.items).toEqual([later]);
  expect(pages.active).toBe(later.id);
});

test("review links fix both endpoints, their mode and the chosen merge parent", () => {
  const repository = "repo";

  const targets: DiffPage["target"][] = [
    { side: "staged" },
    { side: "worktree" },
    { side: "commit", commitOid: "merge", parentOid: "first" },
    { side: "commit", commitOid: "merge", parentOid: "second" },
    { side: "compare", baseOid: "main", tipOid: "tip", mode: "direct" },
    { side: "compare", baseOid: "main", mode: "direct" },
    {
      side: "compare",
      baseOid: "ancestor",
      originalBaseOid: "main",
      mergeBaseOid: "ancestor",
      mode: "merge-base",
      tipOid: "feature",
      baseRef: "refs/heads/main",
      tipRef: "refs/heads/feature",
    },
  ];

  const ids = new Set<string>();

  for (const target of targets) {
    const page = diffPage(repository, target);
    const query = reviewQuery(page);

    expect(reviewFromQuery(query)).toMatchObject({ target });
    ids.add(reviewPositionKey(page));
  }

  expect(ids.size).toBe(targets.length);

  const source = revisionPage(repository, "first", "old file.md");

  expect(reviewFromQuery(reviewQuery(source))).toEqual(source);

  expect(
    reviewFromQuery({ repo: repository, review: "compare", base: "main", mode: "merge-base" }),
  ).toBeUndefined();
});

test("reopening the former path of a retargeted draft opens a separate page", () => {
  const opened = filePage("a.txt");
  let pages = openPage({ items: [] }, opened);

  pages = openPage(pages, filePage("a.txt", "d"));
  // Save as, rename and move retarget the bound draft; the page follows its path.
  pages = { ...pages, items: pages.items.map((page) => ({ ...page, path: "b.txt" })) };
  pages = openPage(pages, filePage("a.txt"));

  expect(pages.items).toMatchObject([
    { id: opened.id, path: "b.txt", draftId: "d" },
    { path: "a.txt", draftId: undefined },
  ]);

  expect(pages.active).not.toBe(opened.id);
  pages = openPage(pages, filePage("b.txt", "d"));
  expect(pages.items).toHaveLength(2);
  expect(pages.active).toBe(opened.id);
});

test("repeated opening by path reuses the page without a stable path identity", () => {
  let pages = openPage({ items: [] }, filePage("a.txt"));
  const id = pages.active;

  pages = openPage(pages, filePage("a.txt"));
  pages = openPage(pages, filePage("a.txt", "d"));
  pages = openPage(pages, filePage("a.txt", "d"));
  expect(pages.items).toEqual([{ kind: "file", id, path: "a.txt", draftId: "d" }]);
});

test("history restores a replaced review but preserves the live position of an open tab", () => {
  const page = diffPage("project", { side: "worktree" });
  const remembered = { file: { path: "before.ts", status: "M" }, offset: 0 };
  const current = { file: { path: "now.ts", status: "M" }, offset: 0 };

  const restored = openPage({ items: [] }, page, { initialPosition: remembered });

  expect(restored.items).toEqual([{ ...page, position: remembered }]);

  const reading: WorkPage | undefined = restored.items.find((item) => item.id === restored.active);

  if (reading?.kind !== "diff") {
    throw new Error("Expected to restore the review");
  }

  reading.position.file = current.file;
  expect(remembered.file.path).toBe("before.ts");

  const reopened = openPage(restored, diffPage(page.repoId, page.target), {
    initialPosition: remembered,
  });

  expect(reopened.items).toEqual([{ ...page, position: current }]);
});
