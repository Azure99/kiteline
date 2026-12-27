import type { Repositories } from "../src/git/repos.js";
import { afterEach, assert, beforeEach, expect, test, vi } from "vitest";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import {
  chmod,
  link,
  mkdtemp,
  mkdir,
  writeFile,
  readdir,
  readFile,
  rm,
  rename,
  symlink,
  readlink,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MetadataStore } from "../src/metadata.js";
import { testConfig } from "./support/config.js";
import { observeProcess } from "./support/control-process.js";
import {
  gitRepoFixture,
  isolateGitEnvironment,
  selectChanges,
  workspaceFixture,
  gitFilename,
} from "./support/git.js";
import { stagePaths, unstagePaths, reviewDiscard, discard } from "../src/git/changes.js";
import { GitWriteQueue, type GitWriteRequest } from "../src/git/queue.js";
import { gitRead, gitWrite } from "../src/git/process.js";
import { commit, createBranch, deleteBranch, switchBranch } from "../src/git/refs.js";
import { headIdentity } from "../src/git/observe.js";
import { observeIndex, status } from "../src/git/status.js";
import { readDiff, readDiffFiles } from "../src/git/diff.js";
import {
  AppError,
  errorReply,
  limits,
  type GitOutput,
  type GitStatus,
  type Reply,
  type Repo,
  type RpcResult,
  type Workspace,
} from "@kiteline/shared/protocol";

const exec = promisify(execFile);
const roots: string[] = [];
const signal = () => new AbortController().signal;

// The process fixtures use the same queue scope for commits, tags and credential helpers.
function queueRequest(
  workspace: Workspace,
  repo: Repo,
  admission: AbortSignal = signal(),
): GitWriteRequest {
  return {
    workspaceId: workspace.id,
    repoId: repo.id,
    method: "git.commit",
    scope: "entry",
    admission,
  };
}

function killTestProcess(pid: number) {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
  }
}

beforeEach(async () => {
  roots.push(await isolateGitEnvironment());
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

async function setup(): Promise<{
  root: string;
  cli: (...args: string[]) => Promise<string>;
  repo: Repo;
  repos: Repositories;
  workspace: Workspace;
  write: (path: string, content: string) => Promise<void>;
  stage: (paths: string[]) => Promise<RpcResult<"git.stage">>;
  unstage: (paths: string[]) => Promise<RpcResult<"git.unstage">>;
}> {
  const root = await mkdtemp(join(tmpdir(), "kiteline-git-write-"));

  roots.push(root);
  const run = await gitRepoFixture(root);
  const cli = async (...args: string[]) => (await run(...args)).stdout;
  const home = await mkdtemp(join(tmpdir(), "kiteline-git-write-meta-"));

  roots.push(home);
  const metadata = new MetadataStore(testConfig(home), () => {});
  const { workspace, repos, repo } = await workspaceFixture(root, metadata);

  return {
    root,
    cli,
    repo,
    repos,
    workspace,
    write: async (path: string, content: string) => {
      await mkdir(join(root, path, ".."), { recursive: true });
      await writeFile(join(root, path), content);
    },
    stage: async (paths) => {
      const page = await status(repo, 0, undefined, signal());

      return stagePaths(repo, selectChanges(page, paths, "stage"), signal());
    },
    unstage: async (paths) => {
      const page = await status(repo, 0, undefined, signal());

      return unstagePaths(repo, selectChanges(page, paths, "unstage"), signal());
    },
  };
}

test("stage and unstage exact names on unborn HEAD, keeping other staged data", async () => {
  const { root, cli, repo, write, stage, unstage } = await setup();
  const name = gitFilename({ windows: "-file [abc]", posix: "-file\t[abc]*\n" });

  await write(name, "first");
  await write("third", "keep");
  await stage([name, "third"]);
  await unstage([name]);
  expect(await cli("ls-files", "-z")).toBe("third\0");
  expect(await readFile(join(root, name), "utf8")).toBe("first");
  await stage([name]);
  const review = await reviewDiscard(repo, [name], "all", signal());

  await discard(repo, review.paths, "all", review.reviewToken, signal());
  await expect(readFile(join(root, name))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await cli("ls-files", "-z")).toBe("third\0");
});

test("unstaging checks the selected HEAD entry but tolerates an unrelated commit", async () => {
  const { repo, cli, write } = await setup();

  await write("policy", "limit 25\n");
  await cli("add", "policy");
  await cli("commit", "-m", "original policy");
  await write("policy", "limit 50\n");
  await cli("add", "policy");
  const page = await status(repo, 0, undefined, signal());
  const selected = selectChanges(page, ["policy"], "unstage");

  await cli("switch", "-c", "other");
  await expect(unstagePaths(repo, selected, signal())).rejects.toMatchObject({ code: "conflict" });
  await cli("switch", "main");
  await write("policy", "limit 100\n");
  await cli("commit", "--only", "-m", "different policy", "--", "policy");
  await write("policy", "limit 50\n");
  await cli("add", "policy");
  await expect(unstagePaths(repo, selected, signal())).rejects.toMatchObject({ code: "conflict" });
  expect(await cli("show", ":policy")).toBe("limit 50\n");

  const current = await status(repo, 0, undefined, signal());

  await write("notes", "unrelated\n");
  await cli("add", "notes");
  await cli("commit", "--only", "-m", "notes", "--", "notes");
  await unstagePaths(repo, selectChanges(current, ["policy"], "unstage"), signal());
  expect(await cli("show", ":policy")).toBe("limit 100\n");
});

test.skipIf(process.platform === "win32")(
  "staging rejects an untracked file replaced by a symlink even when the list token is unchanged",
  async () => {
    const { root, repo, cli, write } = await setup();

    await write("policy", "limit 50\n");
    const page = await status(repo, 0, undefined, signal());
    const selected = selectChanges(page, ["policy"], "stage");

    await rm(join(root, "policy"));
    await symlink("other-policy", join(root, "policy"));
    const updated = await status(repo, 0, undefined, signal());

    expect(updated.listToken).toBe(page.listToken);
    await expect(stagePaths(repo, selected, signal())).rejects.toMatchObject({ code: "conflict" });
    expect(await cli("ls-files")).toBe("");
  },
);

// Windows: the direct POSIX Git wrapper and PATH fixture are not ported.
test.skipIf(process.platform === "win32").each(["file", "symlink", "untracked"])(
  "staging preserves scope when %s becomes a directory",
  async (kind) => {
    const { root, cli, write, stage } = await setup();

    await write("third", "base");
    if (kind === "symlink") {
      await symlink("third", join(root, "selected"));
    } else {
      await write("selected", "base");
    }

    await cli("add", "--", ...(kind === "untracked" ? ["third"] : ["third", "selected"]));
    await cli("commit", "-m", "base");
    if (kind === "symlink") {
      await rm(join(root, "selected"));
      await symlink("other", join(root, "selected"));
    } else {
      await write("selected", "changed");
    }

    await write("third", "unrelated staged content");
    await cli("add", "third");
    const actual = (await exec("/bin/sh", ["-c", "command -v git"])).stdout.trim();
    const bin = join(root, ".git/bin");

    await mkdir(bin);

    await writeFile(
      join(bin, "git"),
      `#!/bin/sh
case " $* " in
  *" add -A "*)
    rm -- selected
    mkdir -- selected
    printf '%s' unselected > selected/child
    ;;
esac
exec '${actual.replaceAll("'", "'\\''")}' "$@"
`,
    );

    await chmod(join(bin, "git"), 0o755);
    vi.stubEnv("PATH", bin + ":" + process.env.PATH);
    await stage(["selected"]);
    expect(await cli("ls-files", "-z")).toBe("third\0");
    expect(await cli("show", ":third")).toBe("unrelated staged content");
    expect(await readFile(join(root, "selected/child"), "utf8")).toBe("unselected");
  },
);

test("selected repositories and linked worktrees own storage while retaining identity and hooks", async () => {
  const { root, repo, cli, repos, workspace, write } = await setup();
  const otherRoot = await mkdtemp(join(tmpdir(), "kiteline-git-write-other-"));

  roots.push(otherRoot);
  const otherGit = await gitRepoFixture(otherRoot);

  await write("base.txt", "base\n");
  await cli("add", ".");
  await cli("commit", "-m", "base");
  await writeFile(join(otherRoot, "other.txt"), "other\n");
  await otherGit("add", ".");
  await otherGit("commit", "-m", "other");
  const linked = join(root, "linked");

  await cli("worktree", "add", "-b", "linked", linked);
  const hooks = join(root, "hooks");

  await mkdir(hooks);

  await writeFile(
    join(hooks, "pre-commit"),
    `#!/bin/sh
git diff --cached --name-only > hook-seen
`,
  );

  await chmod(join(hooks, "pre-commit"), 0o755);
  const config = join(process.env.HOME!, ".gitconfig");

  await writeFile(config, `[core]\n\thooksPath = ${JSON.stringify(hooks.replaceAll("\\", "/"))}\n`);
  const cleanEnv = { ...process.env };
  const otherIndex = await readFile(join(otherRoot, ".git/index"));
  const otherHead = (await otherGit("rev-parse", "HEAD")).stdout;

  for (const [name, value] of Object.entries({
    GIT_DIR: join(otherRoot, ".git"),
    GIT_WORK_TREE: otherRoot,
    GIT_COMMON_DIR: join(otherRoot, ".git"),
    GIT_INDEX_FILE: join(otherRoot, ".git/index"),
    GIT_OBJECT_DIRECTORY: join(otherRoot, ".git/objects"),
    GIT_CONFIG_GLOBAL: config,
    GIT_AUTHOR_NAME: "Selected Author",
    GIT_AUTHOR_EMAIL: "selected@example.test",
  })) {
    vi.stubEnv(name, value);
  }

  try {
    const found = await repos.discover(workspace.id, undefined, signal());

    expect(found.complete).toBe(true);
    const linkedRepo = found.repos.find((candidate) => candidate.rootPath === linked)!;

    expect(found.repos.find((candidate) => candidate.id === repo.id)).toBeDefined();
    expect(linkedRepo.commonDir).toBe(repo.commonDir);
    expect(linkedRepo.gitDir).not.toBe(repo.gitDir);
    for (const selected of [repo, linkedRepo]) {
      await writeFile(join(selected.rootPath, "selected.txt"), selected.rootPath + "\n");

      const page = await status(selected, 0, undefined, signal());

      await stagePaths(selected, selectChanges(page, ["selected.txt"], "stage"), signal());
      await commit(selected, "selected", (await observeIndex(selected, signal())).token, signal());

      const actual = await exec("git", ["log", "-1", "--format=%an <%ae>: %s"], {
        cwd: selected.rootPath,
        env: cleanEnv,
      });

      expect(actual.stdout).toBe("Selected Author <selected@example.test>: selected\n");
      expect(await readFile(join(selected.rootPath, "hook-seen"), "utf8")).toBe("selected.txt\n");
    }

    expect(await readFile(join(otherRoot, ".git/index"))).toEqual(otherIndex);

    expect(
      (await exec("git", ["rev-parse", "HEAD"], { cwd: otherRoot, env: cleanEnv })).stdout,
    ).toBe(otherHead);
  } finally {
    await repos.close();
  }
});

// Windows: Win32 paths cannot represent the fixture's raw non-UTF-8 filenames.
test.skipIf(process.platform === "win32").each(["stage", "unstage", "discard"])(
  "%s blocks an unselected non-UTF-8 index descendant before writing",
  async (kind) => {
    const { root, cli, repo, write, stage, unstage } = await setup();

    await cli("config", "status.renames", "false");
    await write("a", "original parent\n");
    await write("third", "unselected\n");
    await cli("add", ".");
    await cli("commit", "-m", "base");
    await rm(join(root, "a"));
    await mkdir(join(root, "a"));
    const bad = Buffer.concat([Buffer.from(root + "/a/"), Buffer.from([0xff])]);

    await writeFile(bad, "unselected child\n");
    await cli("add", "-A");
    await rm(join(root, "a"), { recursive: true });
    if (kind === "stage") {
      await write("a", "replacement parent\n");
    }

    const before = (
      await exec("git", ["ls-files", "--stage", "-z"], { cwd: root, encoding: "buffer" })
    ).stdout;

    let operation: ReturnType<typeof stage | typeof unstage | typeof reviewDiscard>;

    if (kind === "stage") {
      operation = stage(["a"]);
    } else if (kind === "unstage") {
      operation = unstage(["a"]);
    } else {
      operation = reviewDiscard(repo, ["a"], "all", signal());
    }

    await expect(operation).rejects.toMatchObject({
      code: "conflict",
      details: { blockedPaths: [], invalidPaths: ["\\x61\\x2f\\xff"] },
    });

    expect(
      (await exec("git", ["ls-files", "--stage", "-z"], { cwd: root, encoding: "buffer" })).stdout,
    ).toEqual(before);

    expect(await readFile(join(root, "third"), "utf8")).toBe("unselected\n");
    if (kind === "stage") {
      expect(await readFile(join(root, "a"), "utf8")).toBe("replacement parent\n");
    }
  },
);

// Windows: Win32 paths cannot represent the adjacent raw non-UTF-8 filenames.
test.skipIf(process.platform === "win32")(
  "legal replacement-character names can be staged and discarded beside invalid names",
  async () => {
    const { root, cli, repo, write, stage, unstage } = await setup();

    await write("\uFFFD", "valid\n");
    const bad = Buffer.concat([Buffer.from(root + "/"), Buffer.from([0xff])]);

    await writeFile(bad, "invalid\n");
    await cli("add", ".");
    await commit(repo, "base", (await observeIndex(repo, signal())).token, signal());
    expect((await status(repo, 0, undefined, signal())).stagedCount).toBe(0);
    await write("\uFFFD", "changed\n");
    await stage(["\uFFFD"]);
    expect(await cli("show", ":\uFFFD")).toBe("changed\n");
    await unstage(["\uFFFD"]);
    const review = await reviewDiscard(repo, ["\uFFFD"], "worktree", signal());

    await discard(repo, review.paths, "worktree", review.reviewToken, signal());
    expect(await readFile(join(root, "\uFFFD"), "utf8")).toBe("valid\n");
    expect(await readFile(bad, "utf8")).toBe("invalid\n");
    await rm(join(root, "\uFFFD"));
    await mkdir(join(root, "\uFFFD"));
    await writeFile(Buffer.concat([Buffer.from(root + "/\uFFFD/"), Buffer.from([0xe9])]), "child");

    await expect(reviewDiscard(repo, ["\uFFFD"], "worktree", signal())).rejects.toMatchObject({
      code: "conflict",
      details: { blockedPaths: ["\uFFFD"], invalidPaths: ["\\xef\\xbf\\xbd\\x2f\\xe9"] },
    });
  },
);

// Windows: the fixture requires newline/wildcard filenames and case-sensitive siblings.
test
  .skipIf(process.platform === "win32")
  .each([
    "GIT_LITERAL_PATHSPECS",
    "GIT_GLOB_PATHSPECS",
    "GIT_NOGLOB_PATHSPECS",
    "GIT_ICASE_PATHSPECS",
  ])("selected paths and hooks retain their matching rules with inherited %s", async (variable) => {
  const { root, repo, cli, write, stage, unstage } = await setup();
  const path = "literal[*]\nfile.txt";

  await write(path, "base\n");
  await write("unselected.txt", "base\n");
  await cli("add", ".");
  await cli("commit", "-m", "base");

  await write(
    ".git/hooks/post-index-change",
    `#!/bin/sh
git diff --cached --name-only -z -- '*.txt' > .git/hook-files
`,
  );

  await chmod(join(root, ".git/hooks/post-index-change"), 0o755);

  await write(
    ".git/hooks/pre-commit",
    `#!/bin/sh
if test -n "$(git diff --cached --name-only -- '*.txt')"; then
  echo hook-rejected >&2
  exit 1
fi
`,
  );

  await chmod(join(root, ".git/hooks/pre-commit"), 0o755);
  await write(path, "changed\n");
  await write("unselected.txt", "not selected\n");
  await write("LITERAL[*]\nfile.txt", "unselected case variant\n");
  vi.stubEnv(variable, "1");
  await stage([path]);
  expect(await readFile(join(root, ".git/hook-files"), "utf8")).toBe(path + "\0");

  await expect(
    commit(repo, "blocked", (await observeIndex(repo, signal())).token, signal()),
  ).rejects.toMatchObject({
    outcome: "unknown",
    result: {
      headUnchanged: true,
      exitCode: 1,
      stderr: expect.stringContaining("hook-rejected"),
    },
  });

  expect(await cli("log", "-1", "--format=%s")).toBe("base\n");
  await stage(["unselected.txt"]);
  await unstage([path]);
  expect(await readFile(join(root, ".git/hook-files"), "utf8")).toBe("unselected.txt\0");
  const review = await reviewDiscard(repo, [path], "worktree", signal());

  await discard(repo, review.paths, "worktree", review.reviewToken, signal());
  expect(await readFile(join(root, path), "utf8")).toBe("base\n");
  expect(await readFile(join(root, "unselected.txt"), "utf8")).toBe("not selected\n");
  expect(await cli("show", ":unselected.txt")).toBe("not selected\n");
});

test("copy diff, unstage and discard leave independent source changes intact", async () => {
  const { root, repo, cli, write, stage, unstage } = await setup();
  const lineCount = 100;
  const original = Array.from({ length: lineCount }, (_, index) => `line ${index}\n`).join("");

  await write("source.txt", original);
  await cli("add", ".");
  await cli("commit", "-m", "base");
  await cli("config", "status.renames", "copies");
  await write("copy.txt", original);
  await write("source.txt", original + "source staged change\n");
  await stage(["copy.txt", "source.txt"]);
  const before = await status(repo, 0, undefined, signal());

  expect(before.entries.find((entry) => entry.path === "copy.txt")).toMatchObject({
    indexStatus: "C",
    oldPath: "source.txt",
  });

  const staged = await readDiffFiles(repo, { side: "staged" }, { offset: 0 }, signal());

  expect(staged.files).toEqual([
    { path: "copy.txt", status: "A" },
    { path: "source.txt", status: "M" },
  ]);

  const patch = await readDiff(
    repo,
    { side: "staged" },
    { path: "copy.txt", status: "A" },
    signal(),
  );

  expect(patch.summary).toMatchObject({ additions: lineCount, deletions: 0 });
  expect(patch.patch).toContain(`+line ${lineCount - 1}`);
  expect(patch.patch).not.toContain("source staged change");
  await unstage(["copy.txt"]);
  expect(await cli("diff", "--cached", "--name-only")).toBe("source.txt\n");
  await stage(["copy.txt"]);
  const review = await reviewDiscard(repo, ["copy.txt"], "all", signal());

  expect(review.paths).toEqual(["copy.txt"]);
  await discard(repo, review.paths, "all", review.reviewToken, signal());
  await expect(readFile(join(root, "copy.txt"))).rejects.toMatchObject({ code: "ENOENT" });

  expect(await readFile(join(root, "source.txt"), "utf8")).toBe(
    original + "source staged change\n",
  );

  expect(await cli("show", ":source.txt")).toBe(original + "source staged change\n");
});

test.each([false, true])(
  "file/directory replacement stages and unstages by explicit leaves (%s)",
  async (directoryFirst) => {
    const { root, cli, write, stage, unstage } = await setup();
    const old = directoryFirst ? ["config/a", "config/b"] : ["config"];
    const next = directoryFirst ? ["config"] : ["config/a", "config/b"];

    for (const path of [...old, "third"]) {
      await write(path, path);
    }

    await cli("add", ".");
    await cli("commit", "-m", "base");
    await write("third", "staged unrelated");
    await stage(["third"]);
    const third = await cli("show", ":third");

    await rm(join(root, "config"), { recursive: true });
    for (const path of next) {
      await write(path, "new " + path);
    }

    await expect(stage([next[0]!])).rejects.toMatchObject({
      code: "conflict",
      details: { blockedPaths: expect.arrayContaining(old) },
    });

    for (const path of old) {
      await stage([path]);
    }

    for (const path of next) {
      await stage([path]);
    }

    await expect(unstage([old[0]!])).rejects.toMatchObject({ code: "conflict" });
    for (const path of next) {
      await unstage([path]);
    }

    for (const path of old) {
      await unstage([path]);
    }

    expect(await cli("diff", "--cached", "--name-only")).toBe("third\n");
    expect(await cli("show", ":third")).toBe(third);
    for (const path of next) {
      expect(await readFile(join(root, path), "utf8")).toBe("new " + path);
    }
  },
);

test("exact index actions allow related removals in the same batch and preserve sibling prefixes", async () => {
  const { root, cli, write, stage, unstage } = await setup();

  await write("config", "old file");
  await write("config-other/deep/file", "independent");
  await cli("add", ".");
  await cli("commit", "-m", "base");
  await write("config-other/deep/file", "independent staged change");
  await stage(["config-other/deep/file"]);
  await rm(join(root, "config"));
  await write("config/deep/file", "new child");

  await expect(stage(["config/deep/file"])).rejects.toMatchObject({
    details: { blockedPaths: ["config"] },
  });

  await stage(["config", "config/deep/file"]);
  expect(await cli("show", ":config/deep/file")).toBe("new child");

  await expect(unstage(["config"])).rejects.toMatchObject({
    details: { blockedPaths: ["config/deep/file"] },
  });

  await unstage(["config", "config/deep/file"]);
  expect(await cli("diff", "--cached", "--name-only")).toBe("config-other/deep/file\n");
  expect(await cli("show", ":config-other/deep/file")).toBe("independent staged change");
});

test("discarding a rename protects a replacement at the old path without blocking separate changes", async () => {
  const { root, cli, repo, write, stage, unstage } = await setup();

  await write("old", "one\ntwo\nthree\n");
  await write("third", "base");
  await cli("add", ".");
  await cli("commit", "-m", "base");
  await cli("mv", "old", "new");
  await write("new", "one\ntwo\nchanged\n");
  await write("old", "independent");
  await stage(["new"]);
  expect(await cli("show", "HEAD:old")).toBe("one\ntwo\nthree\n");
  expect(await cli("ls-files", "--", "old")).toBe("");
  await write("new", "later");
  const work = await reviewDiscard(repo, ["new"], "worktree", signal());

  await discard(repo, work.paths, "worktree", work.reviewToken, signal());
  expect(await readFile(join(root, "old"), "utf8")).toBe("independent");

  await expect(reviewDiscard(repo, ["new"], "all", signal())).rejects.toMatchObject({
    code: "conflict",
    details: { blockedPaths: ["old"] },
  });

  await rename(join(root, "old"), join(root, "backup"));
  const all = await reviewDiscard(repo, ["new"], "all", signal());

  expect(all.paths).toEqual(["new", "old"]);
  await link(join(root, "new"), join(root, "old"));
  const beforeIndex = await cli("ls-files", "--stage", "-z");
  const beforeNew = await readFile(join(root, "new"));

  await expect(discard(repo, all.paths, "all", all.reviewToken, signal())).rejects.toMatchObject({
    code: "conflict",
    details: { blockedPaths: ["old"] },
  });

  expect(await cli("ls-files", "--stage", "-z")).toBe(beforeIndex);
  expect(await readFile(join(root, "new"))).toEqual(beforeNew);
  expect(await readFile(join(root, "old"))).toEqual(beforeNew);
  const independent = await reviewDiscard(repo, ["old"], "all", signal());

  expect(independent.summary).toEqual([{ path: "old", action: "delete" }]);
  await discard(repo, independent.paths, "all", independent.reviewToken, signal());
  expect(await cli("ls-files", "--", "old")).toBe("");
  await rename(join(root, "backup"), join(root, "old"));
  await unstage(["new", "old"]);
  expect(await cli("diff", "--cached", "--name-only")).toBe("");
  expect(await readFile(join(root, "old"), "utf8")).toBe("independent");
}, 15000);

test.each(["tracked", "untracked"])(
  "discard rejects the whole batch if a %s file is replaced while reading a later file",
  async (kind) => {
    const { root, cli, repo, write } = await setup();

    await write("report", "original report\n");
    if (kind === "tracked") {
      await write("agenda", "original agenda\n");
    }

    await cli("add", ".");
    await cli("commit", "-m", "base");
    await write("agenda", "draft\n");
    await write("minutes", "staged minutes\n");
    await cli("add", "minutes");
    await write("report", "revised report\n");
    const paths = ["agenda", "minutes", "report"];
    const review = await reviewDiscard(repo, paths, "all", signal());

    await write("pending", "final\n");
    const open = fs.open;

    const observer = vi.spyOn(fs, "open").mockImplementation(async (path, ...options) => {
      if (path === join(repo.rootPath, "report")) {
        await rename(join(root, "pending"), join(root, "agenda"));
      }

      return open(path, ...options);
    });

    syncBuiltinESMExports();
    try {
      await expect(
        discard(repo, review.paths, "all", review.reviewToken, signal()),
      ).rejects.toMatchObject({ code: "conflict" });
    } finally {
      observer.mockRestore();
      syncBuiltinESMExports();
    }

    expect(await readFile(join(root, "agenda"), "utf8")).toBe("final\n");
    expect(await cli("show", ":minutes")).toBe("staged minutes\n");
    expect(await readFile(join(root, "report"), "utf8")).toBe("revised report\n");
  },
);

test("discard reports completed steps if the index hook updates a file awaiting restoration", async () => {
  const { root, cli, repo, write } = await setup();

  await write("agenda", "original agenda\n");
  await cli("add", ".");
  await cli("commit", "-m", "base");
  await write("agenda", "draft\n");
  await write("minutes", "staged minutes\n");
  await cli("add", "minutes");
  const review = await reviewDiscard(repo, ["agenda", "minutes"], "all", signal());

  await write(".git/hooks/post-index-change", "#!/bin/sh\necho 'updated agenda' > agenda\n");
  await chmod(join(root, ".git/hooks/post-index-change"), 0o755);

  await expect(
    discard(repo, review.paths, "all", review.reviewToken, signal()),
  ).rejects.toMatchObject({
    code: "conflict",
    outcome: "partial",
    result: { changedPaths: ["minutes"] },
  });

  expect(await readFile(join(root, "agenda"), "utf8")).toBe("updated agenda\n");
  expect(existsSync(join(root, "minutes"))).toBe(false);
  expect(await cli("diff", "--cached", "--name-only")).toBe("");
});

test("discarding both rows of a case-only rename restores the old name and contents", async () => {
  const { root, cli, repo, write } = await setup();

  await cli("config", "status.renames", "false");
  await write("report", "template\n");
  await cli("add", "report");
  await cli("commit", "-m", "base");
  await cli("mv", "report", "intermediate");
  await cli("mv", "intermediate", "Report");
  const paths = ["Report", "report"];
  const pending = await reviewDiscard(repo, paths, "all", signal());

  await write("Report", "uncommitted review\n");

  await expect(
    discard(repo, pending.paths, "all", pending.reviewToken, signal()),
  ).rejects.toMatchObject({ code: "conflict" });

  expect(await readFile(join(root, "Report"), "utf8")).toBe("uncommitted review\n");

  if (existsSync(join(root, "report"))) {
    await expect(reviewDiscard(repo, ["report"], "all", signal())).rejects.toMatchObject({
      code: "conflict",
      details: { blockedPaths: ["report"] },
    });
  }

  const both = await reviewDiscard(repo, paths, "all", signal());

  await discard(repo, both.paths, "all", both.reviewToken, signal());
  expect(await cli("ls-files")).toBe("report\n");
  expect(await readdir(root)).toContain("report");
  expect(await readFile(join(root, "report"), "utf8")).toBe("template\n");
  expect(await cli("status", "--porcelain")).toBe("");
});

test("discard blocks directories and ancestor links before changing index, unlinks only exact symlink", async () => {
  const { root, cli, repo, write } = await setup();

  await write("a/leaf", "tracked");
  await write("flat", "tracked");
  await cli("add", ".");
  await cli("commit", "-m", "base");
  await rename(join(root, "a"), join(root, "outside"));
  await symlink("outside", join(root, "a"));

  await expect(reviewDiscard(repo, ["a/leaf"], "all", signal())).rejects.toMatchObject({
    code: "conflict",
    details: { blockedPaths: ["a"] },
  });

  await rm(join(root, "flat"));
  await write("flat/unselected", "keep");

  await expect(reviewDiscard(repo, ["flat"], "all", signal())).rejects.toMatchObject({
    code: "conflict",
    details: { blockedPaths: ["flat", "flat/unselected"] },
  });

  expect(await cli("diff", "--cached", "--name-only")).toBe("");
  await symlink("outside/leaf", join(root, "loose"));
  const review = await reviewDiscard(repo, ["loose"], "worktree", signal());

  await discard(repo, review.paths, "worktree", review.reviewToken, signal());
  await expect(readlink(join(root, "loose"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(root, "outside/leaf"), "utf8")).toBe("tracked");
  // Raw byte link targets have no Win32 representation.
  if (process.platform !== "win32") {
    await symlink(Buffer.from([255]), join(root, "bytes-link"));
    const bytes = await reviewDiscard(repo, ["bytes-link"], "all", signal());

    await rm(join(root, "bytes-link"));
    await symlink(Buffer.from([254]), join(root, "bytes-link"));

    await expect(
      discard(repo, bytes.paths, "all", bytes.reviewToken, signal()),
    ).rejects.toMatchObject({ code: "conflict" });
  }
});

test("queued writes recheck identity after acquiring the gate without registering a replacement", async () => {
  const { root, repo, repos, workspace } = await setup();
  const parked = await mkdtemp(join(tmpdir(), "kiteline-git-queued-"));

  roots.push(parked);
  const queue = new GitWriteQueue(repos);
  let entered!: () => void;
  let release!: () => void;

  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });

  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const held = queue.run(queueRequest(workspace, repo), async () => {
    entered();
    await gate;
  });

  const operation = vi.fn(async () => {});
  let waiting: Promise<void> | undefined;

  try {
    await Promise.race([started, held]);
    waiting = queue.run(queueRequest(workspace, repo), operation);
    const rejected = expect(waiting).rejects.toMatchObject({ code: "conflict" });

    await rename(join(root, ".git"), join(parked, ".git"));
    await gitRepoFixture(root);
    const replacement = await repos.inspect(root, root, signal());

    expect(replacement.id).not.toBe(repo.id);
    release();
    await held;
    await rejected;
    expect(operation).not.toHaveBeenCalled();
    expect(repos.knownForWorkspace(workspace.id, repo.id)).toEqual(repo);

    await expect(repos.resolve(workspace.id, replacement.id, signal())).rejects.toMatchObject({
      code: "not_found",
    });
  } finally {
    release();
    await Promise.allSettled([held, waiting]);
    await repos.close();
  }
});

test("write queue cancellation is prompt, preserves ordering and bounded output never kills writes", async () => {
  const { root, repo, repos, workspace, cli, write } = await setup();

  await write("base", "base");
  await cli("add", ".");

  await write(
    ".git/hooks/pre-commit",
    `#!/bin/sh
seq 1 10000
sleep 0.2
`,
  );

  await chmod(join(root, ".git/hooks/pre-commit"), 0o755);
  const queue = new GitWriteQueue(repos);

  const first = queue.run(queueRequest(workspace, repo), () =>
    gitWrite(root, ["commit", "-m", "base"], signal()),
  );

  const controller = new AbortController();

  const waiting = queue.run(queueRequest(workspace, repo, controller.signal), async () => {
    throw new Error("must not run");
  });

  controller.abort(new Error("cancel queued"));
  await expect(waiting).rejects.toThrow("cancel queued");
  const result = await first;

  expect(result.truncated).toBe(true);
  expect(await cli("log", "-1", "--format=%s")).toBe("base\n");
});

test("write startup failure is failed while native rejection after startup is unknown", async () => {
  const { root, cli } = await setup();

  await expect(
    gitWrite(join(root, "missing-directory"), ["tag", "not-started"], signal()),
  ).rejects.toMatchObject({
    // CreateProcess reports an invalid cwd through Win32 rather than Node's ENOENT.
    code: process.platform === "win32" ? "io_error" : "not_found",
    outcome: "failed",
  });

  await expect(
    gitWrite(root, ["tag", "not-created", "missing-commit"], signal()),
  ).rejects.toMatchObject({
    code: "io_error",
    outcome: "unknown",
    result: {
      stdout: "",
      stderr: expect.stringContaining("missing-commit"),
      truncated: false,
      exitCode: 128,
    },
  });

  expect(await cli("tag", "--list")).toBe("");
});

// Windows: the fixture uses Git's Unix credential-cache socket.
test.skipIf(process.platform === "win32")(
  "a newly started credential cache survives completion and releases the write queue",
  async () => {
    const { root, cli, repo, repos, workspace } = await setup();
    const socket = join(root, ".git/credential-cache/socket");
    const input = "protocol=https\nhost=example.test\nusername=test\npassword=synthetic\n\n";

    await cli("commit", "--allow-empty", "-m", "base");
    const queue = new GitWriteQueue(repos);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("cache blocked completion")), 2000);

    try {
      const first = queue.run(queueRequest(workspace, repo, controller.signal), () =>
        gitWrite(
          root,
          [
            "-c",
            `credential.helper=cache --timeout=30 --socket=${socket}`,
            "credential",
            "approve",
          ],
          controller.signal,
          { input },
        ),
      );

      const next = queue.run(queueRequest(workspace, repo, controller.signal), () =>
        gitWrite(root, ["tag", "after-cache"], controller.signal),
      );

      await Promise.all([first, next]);
      clearTimeout(timeout);
      controller.abort(new Error("operation already completed"));

      const credential = await gitRead(
        root,
        ["credential-cache", `--socket=${socket}`, "get"],
        signal(),
        {
          input: "protocol=https\nhost=example.test\n\n",
        },
      );

      expect(credential.text).toContain("password=synthetic");
      expect(await cli("tag", "--list")).toBe("after-cache\n");
    } finally {
      clearTimeout(timeout);
      await cli("credential-cache", `--socket=${socket}`, "exit");
    }
  },
);

// Windows: the fixture observes and kills POSIX shell PIDs; Win32 identities are not ported.
test.skipIf(process.platform === "win32")(
  "Git waits for a synchronous hook but leaves its background task running",
  async () => {
    const { root, cli, repo, repos, workspace, write } = await setup();
    let background: number | undefined;
    const controller = new AbortController();

    const timeout = setTimeout(
      () => controller.abort(new Error("background blocked completion")),
      2500,
    );

    try {
      await write(
        ".git/hooks/post-commit",
        `#!/bin/sh
sleep 0.1
echo synchronous > .git/sync-done
sleep 30 </dev/null >/dev/null 2>&1 &
echo $! > .git/background.pid
`,
      );

      await chmod(join(root, ".git/hooks/post-commit"), 0o755);
      const queue = new GitWriteQueue(repos);

      const first = queue.run(queueRequest(workspace, repo, controller.signal), () =>
        gitWrite(root, ["commit", "--allow-empty", "-m", "hook"], controller.signal),
      );

      const next = queue.run(queueRequest(workspace, repo, controller.signal), async () => {
        expect(await readFile(join(root, ".git/sync-done"), "utf8")).toBe("synchronous\n");
        background = Number(await readFile(join(root, ".git/background.pid"), "utf8"));
        const stillRunning: () => Promise<boolean> = await observeProcess(background);

        const result: GitOutput = await gitWrite(
          root,
          ["tag", "after-background"],
          controller.signal,
        );

        expect(await stillRunning()).toBe(true);

        return result;
      });

      await Promise.all([first, next]);
      expect(await cli("tag", "--list")).toBe("after-background\n");
    } finally {
      clearTimeout(timeout);
      background ??= Number(await readFile(join(root, ".git/background.pid"), "utf8"));
      killTestProcess(background);
    }
  },
);

test("Git collects delayed hook output within the output drain deadline", async () => {
  const { root, write } = await setup();

  await write(
    ".git/hooks/post-commit",
    `#!/bin/sh
(
  sleep 0.1
  echo delayed-hook-output >&2
) &
`,
  );

  await chmod(join(root, ".git/hooks/post-commit"), 0o755);
  const result = await gitWrite(root, ["commit", "--allow-empty", "-m", "output"], signal());

  expect(result).toEqual({
    stdout: expect.any(String),
    stderr: expect.stringContaining("delayed-hook-output"),
    truncated: false,
  });
});

test("Git preserves a successful write while its hook still holds the output pipes", async (): Promise<void> => {
  const { root, cli } = await setup();

  await writeFile(
    join(root, ".git/hooks/post-commit"),
    `#!/bin/sh
(cd / && sleep 3) &
echo hook-output >&2
`,
    { mode: 0o755 },
  );

  const result: GitOutput = await gitWrite(
    root,
    ["commit", "--allow-empty", "-m", "written"],
    signal(),
  );

  expect(result).toMatchObject({ stderr: expect.stringContaining("hook-output"), truncated: true });
  expect(await cli("log", "-1", "--format=%s")).toBe("written\n");
});

test("Git preserves a rejection when a background hook holds the output pipes", async (): Promise<void> => {
  const { root } = await setup();

  await writeFile(
    join(root, ".git/hooks/pre-commit"),
    `#!/bin/sh
(cd / && sleep 3) &
echo hook-rejected >&2
exit 1
`,
    { mode: 0o755 },
  );

  await expect(
    gitWrite(root, ["commit", "--allow-empty", "-m", "rejected"], signal()),
  ).rejects.toMatchObject({
    code: "io_error",
    outcome: "unknown",
    result: { exitCode: 1, stderr: expect.stringContaining("hook-rejected"), truncated: true },
  });
});

test("a cancelled Git write has no voluntary exit code", async (): Promise<void> => {
  const { root } = await setup();

  await writeFile(
    join(root, ".git/hooks/pre-commit"),
    `#!/bin/sh
touch .git/hook-ready
exec sleep 30
`,
    { mode: 0o755 },
  );

  const controller: AbortController = new AbortController();

  const running: Promise<GitOutput> = gitWrite(
    root,
    ["commit", "--allow-empty", "-m", "cancel"],
    controller.signal,
  );

  const stopped: Promise<void> = expect(running).rejects.toMatchObject({
    code: "cancelled",
    outcome: "unknown",
    result: { exitCode: null },
  });

  try {
    await vi.waitFor(() => readFile(join(root, ".git/hook-ready")), { timeout: 3_000 });
  } finally {
    controller.abort(new AppError("cancelled", "Cancel during pre-commit"));
    await stopped;
  }
});

// Windows: the fixture observes POSIX shell PIDs and setsid; Win32 identities are not ported.
test.skipIf(process.platform === "win32").each(["", "setsid "])(
  "a background hook (%s) holding output pipes truncates diagnostics without failing the write",
  async (prefix): Promise<void> => {
    const { root, cli, repo, repos, workspace, write } = await setup();
    let escaped: number | undefined;

    try {
      await write("file", "value");
      await cli("add", "file");

      await write(
        ".git/hooks/post-commit",
        `#!/bin/sh
${prefix}sh -c '
  echo $$ > .git/escaped.pid
  exec sleep 30
' &
`,
      );

      await chmod(join(root, ".git/hooks/post-commit"), 0o755);
      const queue = new GitWriteQueue(repos);

      const result = queue.run(queueRequest(workspace, repo), () =>
        gitWrite(root, ["commit", "-m", "committed"], signal()),
      );

      const completed: Promise<void> = expect(result).resolves.toMatchObject({ truncated: true });

      escaped = await vi.waitFor(async (): Promise<number> => {
        const pid: number = Number(await readFile(join(root, ".git/escaped.pid"), "utf8"));

        expect(pid).toBeGreaterThan(0);

        return pid;
      });

      const stillRunning: () => Promise<boolean> = await observeProcess(escaped);

      await completed;
      expect(await cli("log", "-1", "--format=%s")).toBe("committed\n");

      await queue.run(queueRequest(workspace, repo), () =>
        gitWrite(root, ["tag", "after-hook"], signal()),
      );

      expect(await stillRunning()).toBe(true);
    } finally {
      if (escaped) {
        killTestProcess(escaped);
      }
    }
  },
);

// Windows: the fixture observes POSIX shell PIDs and process groups; Win32 identities are not ported.
test.skipIf(process.platform === "win32").each(["cancelled", "timeout"] as const)(
  "%s stops a detached-output hook before releasing the write queue",
  async (reason) => {
    const { root, repo, repos, workspace, cli, write } = await setup();

    await write("base", "base");
    await cli("add", ".");

    await write(
      ".git/hooks/pre-commit",
      `#!/bin/sh
trap '' TERM
exec >/dev/null 2>&1
echo $PPID $$ >.git/hook-ready
sleep 2
echo leaked >.git/hook-leaked
`,
    );

    await chmod(join(root, ".git/hooks/pre-commit"), 0o755);
    const queue = new GitWriteQueue(repos);
    const controller = new AbortController();

    const running = queue.run(queueRequest(workspace, repo, controller.signal), () =>
      gitWrite(root, ["commit", "-m", "cancel"], controller.signal),
    );

    const assertion = expect(running).rejects.toMatchObject({ code: reason, outcome: "unknown" });
    let group: number | undefined;
    let hook: number | undefined;

    try {
      for (let i = 0; ; i++) {
        try {
          [group, hook] = (await readFile(join(root, ".git/hook-ready"), "utf8"))
            .trim()
            .split(/\s+/)
            .map(Number);

          if (group && group > 0 && hook && hook > 0) {
            break;
          }

          throw new Error("Hook readiness has not reported both process IDs");
        } catch (error) {
          if (i === 100) {
            throw error;
          }

          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }

      controller.abort(new AppError(reason, "Stop test Git operation"));
      await assertion;
      await rm(join(root, ".git/hooks/pre-commit"));

      await queue.run(queueRequest(workspace, repo), async () => {
        const state = await exec("ps", ["-p", String(hook), "-o", "stat="]).catch((error) => {
          if (error.code !== 1) {
            throw error;
          }

          return { stdout: "" };
        });

        expect(state.stdout.trim()).toMatch(/^(Z.*)?$/);

        return gitWrite(root, ["commit", "-m", "next"], signal());
      });

      await expect(readFile(join(root, ".git/hook-leaked"))).rejects.toMatchObject({
        code: "ENOENT",
      });

      expect(await cli("log", "-1", "--format=%s")).toBe("next\n");
    } finally {
      controller.abort(new AppError("cancelled", "Clean up test Git operation"));
      await Promise.allSettled([running, assertion]);
      if (group) {
        killTestProcess(-group);
      }
    }
  },
);

// Windows: the fixture observes POSIX shell PIDs and process groups; Win32 identities are not ported.
test.skipIf(process.platform === "win32")(
  "late cancellation preserves Git's rejection and leaves a hook's background process alone",
  async (): Promise<void> => {
    const { root, repo, repos, workspace, write } = await setup();

    await gitWrite(root, ["commit", "--allow-empty", "-m", "base"], signal());

    await write(
      ".git/hooks/pre-commit",
      `#!/bin/sh
echo $PPID > .git/git.pid
sh -c '
  echo $$ > .git/background.pid
  exec sleep 30
' &
echo hook-rejected >&2
exit 1
`,
    );

    await chmod(join(root, ".git/hooks/pre-commit"), 0o755);
    const queue = new GitWriteQueue(repos);
    const controller = new AbortController();

    const running = queue.run(queueRequest(workspace, repo, controller.signal), () =>
      gitWrite(root, ["commit", "--allow-empty", "-m", "draining"], controller.signal),
    );

    const assertion = expect(running).rejects.toMatchObject({
      code: "io_error",
      outcome: "unknown",
      result: { exitCode: 1, stderr: expect.stringContaining("hook-rejected"), truncated: true },
    });

    let group: number | undefined;

    try {
      await expect
        .poll(async () => {
          group = Number(await readFile(join(root, ".git/git.pid"), "utf8"));
          if (!group) {
            return false;
          }

          try {
            process.kill(group, 0);

            return false;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
              throw error;
            }

            return true;
          }
        })
        .toBe(true);

      const backgroundPid: number = Number(
        await readFile(join(root, ".git/background.pid"), "utf8"),
      );

      const stillRunning: () => Promise<boolean> = await observeProcess(backgroundPid);

      const next: Promise<GitOutput> = queue.run(queueRequest(workspace, repo), async () => {
        expect(await stillRunning()).toBe(true);

        return gitWrite(root, ["tag", "after-drain-cancel"], signal());
      });

      controller.abort(new AppError("cancelled", "cancel while draining"));
      await Promise.all([assertion, next]);
    } finally {
      controller.abort(new AppError("cancelled", "Clean up test Git operation"));
      await Promise.allSettled([running, assertion]);
      if (group) {
        killTestProcess(-group);
      }
    }
  },
);

test("commit observes semantic index identity and commits every staged file", async () => {
  const { root, repo, cli, write, stage } = await setup();

  await write("one", "one");
  await write("two", "two");
  await stage(["one"]);
  const old = (await observeIndex(repo, signal())).token;

  await stage(["two"]);
  await expect(commit(repo, "stale", old, signal())).rejects.toMatchObject({ code: "conflict" });
  await write("one", "not staged");

  const result = await commit(
    repo,
    "both files",
    (await observeIndex(repo, signal())).token,
    signal(),
  );

  expect(result.commitOid).toBe((await cli("rev-parse", "HEAD")).trim());
  expect(await cli("show", "HEAD:one")).toBe("one");
  expect(await cli("show", "HEAD:two")).toBe("two");
  expect(await readFile(join(root, "one"), "utf8")).toBe("not staged");
  await stage(["one"]);

  await write(
    ".git/hooks/pre-commit",
    `#!/bin/sh
echo formatted > one
echo hook-rejected >&2
exit 1
`,
  );

  await chmod(join(root, ".git/hooks/pre-commit"), 0o755);

  await expect(
    commit(repo, "rejected", (await observeIndex(repo, signal())).token, signal()),
  ).rejects.toMatchObject({
    outcome: "unknown",
    result: { exitCode: 1, headUnchanged: true, stderr: expect.stringContaining("hook-rejected") },
  });

  expect((await headIdentity(root, signal())).oid).toBe(result.commitOid);
  expect(await readFile(join(root, "one"), "utf8")).toBe("formatted\n");
  expect(await cli("diff", "--cached", "--name-only")).toBe("one\n");
});

// Observe Git's Unix PID so cancellation lands after the commit and before verification.
test.skipIf(process.platform === "win32")(
  "cancelling during post-commit output drain keeps the commit but interrupts verification",
  async (): Promise<void> => {
    const { root, repo, cli, write } = await setup();

    await write("report", "reviewed\n");
    await cli("add", "report");

    // A hook can replace a short submitted message with a subject that doubles in JSON.
    const oversizedSubject: string = '"'.repeat(limits.controlMessageBytes / 2);

    await write(".git/subject", oversizedSubject);

    await writeFile(
      join(repo.gitDir, "hooks/prepare-commit-msg"),
      `#!/bin/sh
cat .git/subject > "$1"
`,
      { mode: 0o755 },
    );

    await writeFile(
      join(repo.gitDir, "hooks/post-commit"),
      `#!/bin/sh
git_pid=$PPID
(
  while kill -0 "$git_pid" 2>/dev/null; do
    sleep 0.02
  done
  echo committed >.git/commit-exited
  sleep 3
) &
`,
      { mode: 0o755 },
    );

    const controller: AbortController = new AbortController();
    const { token } = await observeIndex(repo, signal());

    const writing: Promise<RpcResult<"git.commit">> = commit(
      repo,
      "Report",
      token,
      controller.signal,
    );

    await vi.waitFor(() => readFile(join(repo.gitDir, "commit-exited")));
    controller.abort(new AppError("cancelled", "Cancel after commit"));

    const reply: Reply = await writing.then(
      (result): Reply => ({ id: "commit", outcome: "succeeded", result }),
      (error: unknown): Reply => errorReply("commit", error),
    );

    expect(reply).toMatchObject({
      error: { code: "cancelled" },
      outcome: "unknown",
      result: {
        committed: true,
        commitOid: (await cli("rev-parse", "HEAD")).trim(),
        stdout: expect.stringContaining('] "'),
        truncated: true,
      },
    });

    const wire: string = JSON.stringify({ type: "rpc.result", reply });

    expect(Buffer.byteLength(wire)).toBeLessThanOrEqual(limits.controlMessageBytes);

    expect(await readFile(join(root, "report"), "utf8")).toBe("reviewed\n");
  },
);

test("a post-commit reset cannot substitute the previous commit or its tree", async () => {
  const { root, repo, cli, write } = await setup();

  await cli("commit", "--allow-empty", "-m", "before");
  await cli("checkout", "--detach");
  await write("file", "reviewed");
  await cli("add", "file");

  await write(
    ".git/hooks/post-commit",
    `#!/bin/sh
git rev-parse HEAD > .git/observed
git reset -q --soft HEAD~
`,
  );

  await chmod(join(root, ".git/hooks/post-commit"), 0o755);
  const reviewed = await status(repo, 0, undefined, signal());
  const result = await commit(repo, "written", reviewed.indexToken!, signal());
  const actual = (await readFile(join(root, ".git/observed"), "utf8")).trim();

  expect(result).toEqual({ commitOid: actual });
  expect(await cli("show", `${result.commitOid}:file`)).toBe("reviewed");
  expect(await cli("log", "-1", "--format=%s")).toBe("before\n");
});

// Windows: the direct POSIX Git wrapper and PATH fixture are not ported.
test.skipIf(process.platform === "win32")(
  "a completed commit without a readable ID reports only the known fact",
  async () => {
    const { root, repo, cli, write } = await setup();

    await write("file", "committed content\n");
    await cli("add", "file");
    const token = (await observeIndex(repo, signal())).token;
    const bin = join(root, ".git/bin");

    await mkdir(bin);

    await writeFile(
      join(bin, "git"),
      `#!/bin/sh
case " $* " in
  *" commit -F - "*) exec "$REAL_GIT" "$@" >/dev/null ;;
  *) exec "$REAL_GIT" "$@" ;;
esac
`,
    );

    await chmod(join(bin, "git"), 0o755);
    vi.stubEnv("REAL_GIT", (await exec("/bin/sh", ["-c", "command -v git"])).stdout.trim());
    vi.stubEnv("PATH", bin + ":" + process.env.PATH);

    await expect(commit(repo, "written", token, signal())).rejects.toMatchObject({
      outcome: "unknown",
      code: "io_error",
      message: expect.stringContaining("commit ID"),
      result: { committed: true },
    });

    expect(await cli("log", "main", "-1", "--format=%s")).toBe("written\n");
    expect(await cli("show", "main:file")).toBe("committed content\n");
  },
);

// Windows: the direct POSIX Git wrapper and PATH fixture are not ported.
test.skipIf(process.platform === "win32")(
  "the commit review binds exactly the staged files Git listed",
  async () => {
    const { root, repo, cli, write } = await setup();

    await cli("commit", "--allow-empty", "-m", "base");
    await write("first", "initially staged");
    await write("second", "reviewed");
    await cli("add", "first");
    const bin = join(root, ".git/bin");

    await mkdir(bin);

    await writeFile(
      join(bin, "git"),
      `#!/bin/sh
set -e
case " $* " in
  *" status "*)
    "$REAL_GIT" reset -q HEAD first
    "$REAL_GIT" add second
    ;;
esac
exec "$REAL_GIT" "$@"
`,
    );

    await chmod(join(bin, "git"), 0o755);
    vi.stubEnv("REAL_GIT", (await exec("/bin/sh", ["-c", "command -v git"])).stdout.trim());
    const originalPath = process.env.PATH;

    vi.stubEnv("PATH", bin + ":" + originalPath);
    const reviewed = await status(repo, 0, undefined, signal());

    vi.stubEnv("PATH", originalPath);

    expect(reviewed.entries.filter((entry) => entry.indexStatus === "A")).toMatchObject([
      { path: "second" },
    ]);

    await cli("reset", "-q", "HEAD", "second");
    await cli("add", "first");

    await expect(
      commit(repo, "reviewed second", reviewed.indexToken!, signal()),
    ).rejects.toMatchObject({
      code: "conflict",
    });

    expect(await cli("log", "-1", "--format=%s")).toBe("base\n");
    expect(await cli("diff", "--cached", "--name-only")).toBe("first\n");
  },
);

// Windows: the direct POSIX Git wrapper and PATH fixture are not ported.
test.skipIf(process.platform === "win32")(
  "commit rejects an external branch change during its observation",
  async () => {
    const { root, repo, cli, write } = await setup();

    await write("x", "base x\n");
    await write("y", "main\n");
    await cli("add", ".");
    await cli("commit", "-m", "main");
    await cli("checkout", "-b", "other");
    await write("y", "other\n");
    await cli("commit", "-am", "other");
    const other = (await cli("rev-parse", "HEAD")).trim();

    await cli("checkout", "main");
    await write("x", "staged x\n");
    await cli("add", "x");
    const token = (await observeIndex(repo, signal())).token;
    const actual = (await exec("/bin/sh", ["-c", "command -v git"])).stdout.trim();
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    const release = join(root, ".git/release");
    const ready = join(root, ".git/ready");
    const bin = await mkdtemp(join(tmpdir(), "kiteline-git-gate-"));

    roots.push(bin);

    await writeFile(
      join(bin, "git"),
      `#!/bin/sh
case " $* " in
  *" diff --cached "*)
    : > ${quote(ready)}
    while [ ! -e ${quote(release)} ]; do
      sleep 0.01
    done
    ;;
esac
exec ${quote(actual)} "$@"
`,
    );

    await chmod(join(bin, "git"), 0o755);
    vi.stubEnv("PATH", bin + ":" + process.env.PATH);
    const controller = new AbortController();
    const pending = commit(repo, "must not commit", token, controller.signal);
    const rejected = expect(pending).rejects.toMatchObject({ code: "conflict" });

    try {
      for (let i = 0; ; i++) {
        try {
          await readFile(ready);
          break;
        } catch (error) {
          if (i === 100) {
            throw error;
          }

          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }

      await cli("checkout", "other");
      await writeFile(release, "");
      await rejected;
      expect((await cli("rev-parse", "HEAD")).trim()).toBe(other);
      expect(await cli("show", ":y")).toBe("other\n");
      expect(await cli("show", ":x")).toBe("staged x\n");
    } finally {
      await writeFile(release, "");
      controller.abort();
      await pending.catch(() => {});
    }
  },
);

test("index observations retain unmerged stage identities and commit refuses them", async () => {
  const { repo, cli, write } = await setup();

  await write("a", "base\n");
  await write("b", "other\n");
  await cli("add", ".");
  await cli("commit", "-m", "base");

  const one = (await cli("rev-parse", "HEAD:a")).trim();
  const two = (await cli("rev-parse", "HEAD:b")).trim();

  const conflict = async (ours: string) =>
    gitWrite(repo.rootPath, ["update-index", "--index-info"], signal(), {
      input: `0 ${"0".repeat(40)}\ta\n100644 ${one} 1\ta\n100644 ${ours} 2\ta\n100644 ${two} 3\ta\n`,
    });

  await conflict(one);
  const before = await observeIndex(repo, signal());

  expect(before.hasConflicts).toBe(true);
  await write("a", "unstaged conflict resolution\n");
  expect((await observeIndex(repo, signal())).token).toBe(before.token);
  await conflict(two);
  const after = await observeIndex(repo, signal());

  expect(after.hasConflicts).toBe(true);
  expect(after.token).not.toBe(before.token);
  expect((await status(repo, 0, undefined, signal())).indexToken).toBeUndefined();

  await expect(commit(repo, "unresolved", after.token, signal())).rejects.toThrow(
    "unresolved conflicts",
  );
});

test("branch mutations check target OID and preserve native occupancy and unmerged refusals", async () => {
  const { root, repo, cli, write } = await setup();

  await write("base", "one");
  await cli("add", ".");
  await cli("commit", "-m", "one");
  const first = (await headIdentity(root, signal())).oid!;

  await createBranch(repo, { name: "topic", startOid: first, switch: true }, signal());
  expect(await cli("branch", "--show-current")).toBe("topic\n");
  await write("base", "two");
  await cli("add", ".");
  await cli("commit", "-m", "two");
  const second = (await headIdentity(root, signal())).oid!;

  await expect(deleteBranch(repo, "topic", first, signal())).rejects.toMatchObject({
    code: "conflict",
  });

  await switchBranch(repo, "main", first, signal());
  await expect(deleteBranch(repo, "topic", second, signal())).rejects.toThrow("not fully merged");
  const linked = await mkdtemp(join(tmpdir(), "kiteline-git-write-linked-"));

  roots.push(linked);
  await cli("worktree", "add", linked, "topic");

  await expect(switchBranch(repo, "topic", second, signal())).rejects.toThrow(
    process.platform === "win32" ? linked.replaceAll("\\", "/") : linked,
  );

  expect((await headIdentity(root, signal())).symbolicRef).toBe("refs/heads/main");
  await createBranch(repo, { name: "removable", startOid: first, switch: false }, signal());
  await deleteBranch(repo, "removable", first, signal());
  expect(await cli("branch", "--list", "removable")).toBe("");
});

test("branch creation remains reported when switching would overwrite local edits", async () => {
  const { root, repo, cli, write } = await setup();

  await write("base", "old");
  await cli("add", ".");
  await cli("commit", "-m", "old");
  const first = (await headIdentity(root, signal())).oid!;

  await write("base", "new");
  await cli("add", ".");
  await cli("commit", "-m", "new");
  await write("base", "local edit");

  await expect(
    createBranch(repo, { name: "old-topic", startOid: first, switch: true }, signal()),
  ).rejects.toMatchObject({
    outcome: "partial",
    result: { created: true, switched: false },
  });

  expect((await cli("rev-parse", "refs/heads/old-topic")).trim()).toBe(first);
  expect((await headIdentity(root, signal())).symbolicRef).toBe("refs/heads/main");
  expect(await readFile(join(root, "base"), "utf8")).toBe("local edit");
  await cli("restore", "base");

  const stderrLimitBytes: number = 32 * 1024;

  await write(".git/diagnostic", "checkout-hook-failed\n" + "x".repeat(stderrLimitBytes));

  await write(
    ".git/hooks/post-checkout",
    `#!/bin/sh
cat .git/diagnostic >&2
exit 1
`,
  );

  await chmod(join(root, ".git/hooks/post-checkout"), 0o755);

  await expect(
    createBranch(
      repo,
      { name: "switched-with-hook-error", startOid: first, switch: true },
      signal(),
    ),
  ).rejects.toMatchObject({
    outcome: "partial",
    result: {
      created: true,
      switched: true,
      head: { symbolicRef: "refs/heads/switched-with-hook-error" },
      exitCode: 1,
      stderr: expect.stringContaining("checkout-hook-failed"),
      truncated: true,
    },
  });
});

test("unstaging only the new rename path preserves the old deletion and both disk contents", async () => {
  const { root, cli, write, unstage } = await setup();

  await write("old", "one\ntwo\nthree\n");
  await cli("add", "old");
  await cli("commit", "-m", "base");
  await cli("mv", "old", "new");
  await write("old", "independent old content\n");
  await unstage(["new"]);
  expect(await cli("diff", "--cached", "--name-status")).toBe("D\told\n");
  expect(await cli("ls-files", "--", "old", "new")).toBe("");
  expect(await readFile(join(root, "new"), "utf8")).toBe("one\ntwo\nthree\n");
  expect(await readFile(join(root, "old"), "utf8")).toBe("independent old content\n");

  await unstage(["old"]);
  expect(await cli("diff", "--cached", "--name-only")).toBe("");
  expect(await cli("show", ":old")).toBe("one\ntwo\nthree\n");
  expect(await readFile(join(root, "new"), "utf8")).toBe("one\ntwo\nthree\n");
  expect(await readFile(join(root, "old"), "utf8")).toBe("independent old content\n");
});

test("a replacement blocks restoring a staged deletion until moved, even with intent to add", async () => {
  const { root, cli, repo, write } = await setup();
  const path = "recipe.txt";
  const disk = join(root, path);

  await write(path, "original\n");
  await cli("add", path);
  await cli("commit", "-m", "base");
  await cli("rm", "--cached", path);
  await write(path, "replacement\n");

  const worktree = await reviewDiscard(repo, [path], "worktree", signal());

  expect(worktree.summary).toEqual([{ path, action: "delete" }]);
  await discard(repo, worktree.paths, "worktree", worktree.reviewToken, signal());
  await expect(readFile(disk)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await cli("ls-files", "--", path)).toBe("");

  const missing = await reviewDiscard(repo, [path], "all", signal());

  await write(".gitignore", path);
  await write(path, "replacement\n");

  await expect(
    discard(repo, missing.paths, "all", missing.reviewToken, signal()),
  ).rejects.toMatchObject({
    code: "conflict",
  });

  await expect(reviewDiscard(repo, [path], "all", signal())).rejects.toMatchObject({
    code: "conflict",
    details: { blockedPaths: [path] },
  });

  expect(await readFile(disk, "utf8")).toBe("replacement\n");
  expect(await cli("ls-files", "--", path)).toBe("");
  await cli("add", "-N", "--force", path);

  await expect(reviewDiscard(repo, [path], "all", signal())).rejects.toMatchObject({
    code: "conflict",
    details: { blockedPaths: [path] },
  });

  const backup = join(root, "backup.txt");

  await rename(disk, backup);
  const current = await reviewDiscard(repo, [path], "all", signal());

  await discard(repo, current.paths, "all", current.reviewToken, signal());
  expect(await cli("show", ":" + path)).toBe("original\n");
  expect(await readFile(disk, "utf8")).toBe("original\n");
  expect(await readFile(backup, "utf8")).toBe("replacement\n");
});

test("stage resolves an ordinary conflict from disk while unstage restores HEAD without changing disk", async () => {
  const { root, cli, write, stage, unstage } = await setup();

  await write("file", "base\n");
  await cli("add", "file");
  await cli("commit", "-m", "base");
  await cli("checkout", "-b", "topic");
  await write("file", "topic\n");
  await cli("commit", "-am", "topic");
  await cli("checkout", "main");
  await write("file", "main\n");
  await cli("commit", "-am", "main");
  await expect(cli("merge", "topic")).rejects.toMatchObject({ code: 1 });
  await write("file", "resolved on disk\n");
  await stage(["file"]);
  expect(await cli("ls-files", "--unmerged")).toBe("");
  expect(await cli("show", ":file")).toBe("resolved on disk\n");
  await unstage(["file"]);
  expect(await cli("show", ":file")).toBe("main\n");
  expect(await readFile(join(root, "file"), "utf8")).toBe("resolved on disk\n");
  await cli("merge", "--abort");
  await cli("checkout", "--", "file");
  await expect(cli("merge", "topic")).rejects.toMatchObject({ code: 1 });
  const disk = await readFile(join(root, "file"), "utf8");

  await unstage(["file"]);
  expect(await cli("ls-files", "--unmerged")).toBe("");
  expect(await cli("show", ":file")).toBe("main\n");
  expect(await readFile(join(root, "file"), "utf8")).toBe(disk);
});

test("discard all restores a conflicted file to HEAD while worktree scope refuses it", async () => {
  const { root, cli, repo, write, stage } = await setup();

  await write("file", "base\n");
  await write("other", "base\n");
  await cli("add", ".");
  await cli("commit", "-m", "base");
  await cli("checkout", "-b", "topic");
  await write("file", "topic\n");
  await cli("commit", "-am", "topic");
  await cli("checkout", "main");
  await write("file", "main\n");
  await cli("commit", "-am", "main");
  await expect(cli("merge", "topic")).rejects.toMatchObject({ code: 1 });
  await write("other", "unselected staged\n");
  await stage(["other"]);
  await write("other", "unselected disk\n");
  const index = await cli("ls-files", "--stage", "-z");
  const conflicted = await readFile(join(root, "file"));

  await expect(reviewDiscard(repo, ["file"], "worktree", signal())).rejects.toMatchObject({
    code: "unsupported",
  });

  expect(await cli("ls-files", "--stage", "-z")).toBe(index);
  expect(await readFile(join(root, "file"))).toEqual(conflicted);
  const review = await reviewDiscard(repo, ["file"], "all", signal());

  expect(review.paths).toEqual(["file"]);
  expect(review.summary).toEqual([{ path: "file", action: "restore" }]);
  await discard(repo, review.paths, "all", review.reviewToken, signal());
  expect(await cli("ls-files", "--unmerged")).toBe("");
  expect(await cli("show", ":file")).toBe("main\n");
  expect(await readFile(join(root, "file"), "utf8")).toBe("main\n");
  expect(await cli("show", ":other")).toBe("unselected staged\n");
  expect(await readFile(join(root, "other"), "utf8")).toBe("unselected disk\n");
});

test("stage reports only the confirmed removal when a required clean filter rejects add", async () => {
  const { root, cli, write, stage } = await setup();

  await write("old", "remove me\n");
  await write("third", "keep staged\n");
  await cli("add", ".");
  await cli("commit", "-m", "base");
  await write("third", "unrelated staged content\n");
  await cli("add", "third");
  await rm(join(root, "old"));
  await write("new", "filter must reject\n");
  await write(".git/info/attributes", "new filter=reject\n");
  await cli("config", "filter.reject.clean", "false");
  await cli("config", "filter.reject.required", "true");

  await expect(stage(["old", "new"])).rejects.toMatchObject({
    outcome: "partial",
    result: {
      changedPaths: ["old"],
      exitCode: 128,
      stderr: expect.stringContaining("reject"),
      truncated: false,
    },
  });

  expect(await cli("ls-files", "-z")).toBe("third\0");
  expect(await cli("show", ":third")).toBe("unrelated staged content\n");
  expect(await readFile(join(root, "new"), "utf8")).toBe("filter must reject\n");
});

test("unstage and discard restore a nested literal name without touching sibling changes", async () => {
  const { root, repo, cli, write, stage, unstage } = await setup();
  const path = "nested/[folder]/literal[ab].txt";
  const sibling = "nested/[folder]/literala.txt";

  await write(path, "base\n");
  await write(sibling, "base sibling\n");
  await cli("add", ".");
  await cli("commit", "-m", "base");
  await write(path, "selected change\n");
  await write(sibling, "unselected change\n");
  await stage([path, sibling]);
  await unstage([path]);
  expect(await cli("show", ":" + path)).toBe("base\n");
  expect(await cli("show", ":" + sibling)).toBe("unselected change\n");
  expect(await readFile(join(root, path), "utf8")).toBe("selected change\n");
  const review = await reviewDiscard(repo, [path], "all", signal());

  expect(review.summary).toEqual([{ path, action: "restore" }]);
  await discard(repo, review.paths, "all", review.reviewToken, signal());
  expect(await readFile(join(root, path), "utf8")).toBe("base\n");
  expect(await cli("show", ":" + sibling)).toBe("unselected change\n");
  expect(await readFile(join(root, sibling), "utf8")).toBe("unselected change\n");
});

test("a commit checks both parts of HEAD and ignores later unstaged edits", async (): Promise<void> => {
  const { repo, cli, write, stage } = await setup();

  await cli("commit", "--allow-empty", "-m", "base");
  await write("rates", "Standard shipping\n");
  await stage(["rates"]);
  const original: GitStatus = await status(repo, 0, undefined, signal());

  assert.isDefined(original.indexToken);
  await cli("switch", "-c", "shipping");
  const switched: GitStatus = await status(repo, 0, undefined, signal());

  assert.isDefined(switched.indexToken);
  expect(switched.head.oid).toBe(original.head.oid);

  await expect(commit(repo, "wrong branch", original.indexToken, signal())).rejects.toMatchObject({
    code: "conflict",
    details: { reason: "commit_changed" },
  });

  await cli("commit", "--allow-empty", "--only", "-m", "advance shipping");
  const advanced: GitStatus = await status(repo, 0, undefined, signal());

  assert.isDefined(advanced.indexToken);
  expect(advanced.head.symbolicRef).toBe(switched.head.symbolicRef);

  await expect(commit(repo, "wrong parent", switched.indexToken, signal())).rejects.toMatchObject({
    code: "conflict",
    details: { reason: "commit_changed" },
  });

  await write("rates", "Express shipping\n");
  await commit(repo, "add standard rate", advanced.indexToken, signal());
  expect((await cli("rev-parse", "HEAD^")).trim()).toBe(advanced.head.oid);
  expect(await cli("show", "HEAD:rates")).toBe("Standard shipping\n");
});

test("commit rejects a same-name index replacement and reports changes made by a hook", async () => {
  const { root, repo, cli, write, stage } = await setup();

  await write("price", "50\n");
  await stage(["price"]);
  const initial = await status(repo, 0, undefined, signal());

  await write("price", "75\n");
  await cli("add", "price");

  await expect(commit(repo, "stale", initial.indexToken!, signal())).rejects.toMatchObject({
    code: "conflict",
  });

  expect((await headIdentity(root, signal())).oid).toBeNull();

  const reviewed = await status(repo, 0, undefined, signal());

  await write(
    ".git/hooks/pre-commit",
    `#!/bin/sh
echo 100 > price
echo updated > policy
git add price policy
`,
  );

  await chmod(join(root, ".git/hooks/pre-commit"), 0o755);
  const saved = await commit(repo, "update prices", reviewed.indexToken!, signal());

  expect(saved.commitOid).toBe((await cli("rev-parse", "HEAD")).trim());
  expect(saved.unexpectedChanges?.patch).toContain("-75\n+100");
  expect(saved.unexpectedChanges?.patch).toContain("+updated");
  expect(saved.unexpectedChanges?.truncated).toBe(false);
  expect(await cli("show", "HEAD:price")).toBe("100\n");
  expect(await cli("show", "HEAD:policy")).toBe("updated\n");
});
