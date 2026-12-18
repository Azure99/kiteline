import { afterEach, expect, test, vi } from "vitest";
import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Entry, GitEntry, GitStatus, Repo } from "@kiteline/shared/protocol";
import { status as readGitStatus } from "../../agent/src/git/status";
import { gitRepoFixture, isolateGitEnvironment } from "../../agent/test/support/git";
import {
  fileGitMarker,
  projectFileGitMarkers,
  type FileGitMarkers,
} from "../src/git/file-tree-status";

const repository: Repo = {
  id: "application",
  path: ".",
  rootPath: "/projects/application",
  gitDir: "/projects/application/.git",
  commonDir: "/projects/application/.git",
  available: true,
  linked: false,
};

const temporaryDirectories: string[] = [];

afterEach(async (): Promise<void> => {
  vi.unstubAllEnvs();
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

function changed(
  path: string,
  overrides: Partial<Omit<GitEntry, "path" | "oldPath" | "pathError">> = {},
): GitEntry {
  return {
    path,
    indexStatus: ".",
    worktreeStatus: "M",
    types: { head: "file", index: "file", worktree: "file" },
    conflict: false,
    ...overrides,
  };
}

function status(entries: GitEntry[], overrides: Partial<GitStatus> = {}): GitStatus {
  return {
    head: { symbolicRef: "refs/heads/main", oid: "a".repeat(40) },
    entries,
    offset: 0,
    totalCount: entries.length,
    stagedCount: 0,
    hasConflicts: false,
    indexToken: "index",
    listToken: "list",
    truncated: false,
    ...overrides,
  };
}

function file(path: string, kind: Entry["kind"] = "file"): Entry {
  return { path, name: path.slice(path.lastIndexOf("/") + 1), kind };
}

function project(entries: GitEntry[], repos: Repo[] = [repository]): FileGitMarkers {
  return projectFileGitMarkers({ repo: repository, status: status(entries), repositories: repos });
}

test.each([
  { indexStatus: "M", worktreeStatus: ".", expected: "M" },
  { indexStatus: "A", worktreeStatus: "M", expected: "A" },
  { indexStatus: "A", worktreeStatus: "?", expected: "?" },
  { indexStatus: "A", worktreeStatus: "?", conflict: true, expected: "U" },
  { indexStatus: "R", worktreeStatus: ".", expected: "M" },
  { indexStatus: "T", worktreeStatus: ".", expected: "M" },
  { indexStatus: "C", worktreeStatus: ".", expected: "M" },
])("file status prioritizes $expected for $indexStatus/$worktreeStatus", (example) => {
  const { expected, ...statuses } = example;
  const markers = project([changed("src/main.ts", statuses)]);

  expect(fileGitMarker({ markers, entry: file("src/main.ts") })).toBe(expected);
  expect(fileGitMarker({ markers, entry: file("src", "directory") })).toBe("directory");
});

test("duplicate reported paths combine status by the same priority", () => {
  const markers = project([
    changed("src/main.ts", { indexStatus: "A" }),
    changed("src/main.ts", { worktreeStatus: "?" }),
    changed("src/main.ts", { conflict: true }),
  ]);

  expect(fileGitMarker({ markers, entry: file("src/main.ts") })).toBe("U");
});

test("a repository whose status needs another page produces no file or directory markers", () => {
  for (const partial of [{ nextOffset: 1 }, { offset: 1 }, { truncated: true }]) {
    const markers = projectFileGitMarkers({
      repo: repository,
      status: status([changed("src/main.ts")], partial),
      repositories: [repository],
    });

    expect([...markers.files]).toEqual([]);
    expect([...markers.directories]).toEqual([]);
  }
});

test("nested repositories, gitlinks and deleted paths are excluded while a directly listed changed symlink is marked", () => {
  const nested: Repo = { ...repository, id: "library", path: "packages/library" };

  const markers = project(
    [
      changed("packages/library/index.ts"),
      changed("packages/library-neighbor/index.ts"),
      changed("vendor", { types: { head: "gitlink", index: "gitlink", worktree: "gitlink" } }),
      changed("vendor/inside.ts"),
      changed("link", { types: { head: "symlink", index: "symlink", worktree: "symlink" } }),
      changed("deleted.ts", {
        worktreeStatus: "D",
        types: { head: "file", index: "file", worktree: "absent" },
      }),
    ],
    [repository, nested],
  );

  expect([...markers.files]).toEqual([
    ["packages/library-neighbor/index.ts", "M"],
    ["link", "M"],
  ]);

  expect(fileGitMarker({ markers, entry: file("packages/library", "directory") })).toBeUndefined();
  expect(fileGitMarker({ markers, entry: file("vendor", "directory") })).toBeUndefined();
  expect(fileGitMarker({ markers, entry: file("link", "symlink") })).toBe("M");
});

test("directory rows use a single marker independent of descendant status and count", () => {
  const markers = project([
    changed("src/main.ts", { conflict: true }),
    changed("src/views/panel.ts", { worktreeStatus: "?" }),
  ]);

  expect(fileGitMarker({ markers, entry: file("src", "directory") })).toBe("directory");
  expect(fileGitMarker({ markers, entry: file("src/views", "directory") })).toBe("directory");
  expect(fileGitMarker({ markers, entry: file("other", "directory") })).toBeUndefined();
});

test("matching is exact and rows reached through a symbolic link stay unmarked", () => {
  const markers = project([
    changed("src/Café.ts"),
    changed("src/한국어.ts"),
    changed("src/中文.ts"),
  ]);

  expect(fileGitMarker({ markers, entry: file("src/Café.ts") })).toBe("M");
  expect(fileGitMarker({ markers, entry: file("src/café.ts") })).toBeUndefined();
  expect(fileGitMarker({ markers, entry: file("src/Cafe\u0301.ts") })).toBeUndefined();
  expect(fileGitMarker({ markers, entry: file("src/한국어.ts") })).toBe("M");

  expect(
    fileGitMarker({ markers, entry: file("src/中文.ts"), throughSymlink: true }),
  ).toBeUndefined();
});

test("only the selected repository path is projected into the workspace", () => {
  const nested = { ...repository, path: "packages/application" };

  const markers = projectFileGitMarkers({
    repo: nested,
    status: status([changed("src/main.ts")]),
    repositories: [nested, { ...repository, id: "other", path: "packages/application-other" }],
  });

  expect(fileGitMarker({ markers, entry: file("packages/application/src/main.ts") })).toBe("M");
  expect(fileGitMarker({ markers, entry: file("src/main.ts") })).toBeUndefined();
  expect(fileGitMarker({ markers, entry: file("packages", "directory") })).toBe("directory");
});

test("a former gitlink replaced by a regular file is marked as a type change", () => {
  const markers = project([
    changed("vendor", {
      indexStatus: "T",
      worktreeStatus: ".",
      types: { head: "gitlink", index: "file", worktree: "file" },
    }),
  ]);

  expect(fileGitMarker({ markers, entry: file("vendor") })).toBe("M");
});

test.each(["file to symlink", "symlink to file"] as const)(
  "real Git type changes mark the direct entry and parent for %s while excluding entries reached through a link",
  async (direction) => {
    temporaryDirectories.push(await isolateGitEnvironment());
    const root = await mkdtemp(join(tmpdir(), "kiteline-tree-type-change-"));

    temporaryDirectories.push(root);
    const git = await gitRepoFixture(root);

    await git("config", "core.symlinks", "true");
    await mkdir(join(root, "src"));
    await mkdir(join(root, "target"));
    await writeFile(join(root, "target", "child.txt"), "initial\n");
    const changedPath = join(root, "src", "entry");

    if (direction === "file to symlink") {
      await writeFile(changedPath, "initial file\n");
    } else {
      await symlink("../target", changedPath, "dir");
    }

    await git("add", ".");
    await git("commit", "-m", "initial type");
    await rm(changedPath);
    if (direction === "file to symlink") {
      await symlink("../target", changedPath, "dir");
    } else {
      await writeFile(changedPath, "replacement file\n");
    }

    await git("add", "src/entry");
    await writeFile(join(root, "target", "child.txt"), "changed\n");

    const actualRepository: Repo = {
      ...repository,
      rootPath: root,
      gitDir: join(root, ".git"),
      commonDir: join(root, ".git"),
    };

    const current = await readGitStatus(
      actualRepository,
      0,
      undefined,
      new AbortController().signal,
    );

    expect(current.entries.find((entry) => entry.path === "src/entry")).toMatchObject({
      indexStatus: "T",
      worktreeStatus: ".",
    });

    const markers = projectFileGitMarkers({
      repo: actualRepository,
      status: current,
      repositories: [actualRepository],
    });

    const kind = (await lstat(changedPath)).isSymbolicLink() ? "symlink" : "file";

    expect(fileGitMarker({ markers, entry: file("src/entry", kind) })).toBe("M");
    expect(fileGitMarker({ markers, entry: file("src", "directory") })).toBe("directory");
    expect(fileGitMarker({ markers, entry: file("target/child.txt") })).toBe("M");

    expect(
      fileGitMarker({ markers, entry: file("target/child.txt"), throughSymlink: true }),
    ).toBeUndefined();
  },
);
