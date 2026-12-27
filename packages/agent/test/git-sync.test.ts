import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cp, mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  AppError,
  type GitOperation,
  type HeadIdentity,
  type Repo,
} from "@kiteline/shared/protocol";
import { MetadataStore } from "../src/metadata.js";
import { testConfig } from "./support/config.js";
import { gitRepoFixture, isolateGitEnvironment, workspaceFixture } from "./support/git.js";
import { headIdentity } from "../src/git/observe.js";
import { status } from "../src/git/status.js";
import { commit, finishOperation } from "../src/git/refs.js";
import { readRemotes, syncRemote } from "../src/git/remotes.js";
import { gitWrite } from "../src/git/process.js";

const exec = promisify(execFile);
const roots: string[] = [];

const signal = () => new AbortController().signal;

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
  home: string;
  cli: (...args: string[]) => Promise<string>;
  write: (path: string, text: string) => Promise<void>;
  repo: Repo;
}> {
  const home = await mkdtemp(join(tmpdir(), "kiteline-git-sync-"));

  roots.push(home);
  const root = join(home, "project");

  await mkdir(root);
  const run = await gitRepoFixture(root);
  const cli = async (...args: string[]) => (await run(...args)).stdout;
  const metadata = new MetadataStore(testConfig(home), () => {});
  const { repo } = await workspaceFixture(root, metadata);
  const write = (path: string, text: string) => writeFile(join(root, path), text);

  await write("f", "base\n");
  await write("g", "base\n");
  await cli("add", ".");
  await cli("commit", "-m", "base");

  return { root, home, cli, write, repo };
}

async function operation(repo: Repo) {
  return (await status(repo, 0, undefined, signal())).operation!;
}

async function divergent() {
  const value = await setup();
  const { cli, write } = value;

  await cli("switch", "-c", "topic");
  await write("f", "topic one\n");
  await cli("commit", "-am", "one with exec in subject");
  const first = (await cli("rev-parse", "HEAD")).trim();

  await write("g", "topic two\n");
  await cli("commit", "-am", "two");
  const second = (await cli("rev-parse", "HEAD")).trim();

  await cli("switch", "main");
  await write("f", "main one\n");
  await write("g", "main two\n");
  await cli("commit", "-am", "main");

  return { ...value, first, second };
}

test("manual commit refuses a different set of merge parents with the same staged tree", async () => {
  const { cli, repo, write } = await setup();

  await cli("switch", "-c", "discount");
  await write("f", "discounted shipping\n");
  await cli("commit", "-am", "discount");
  const discount = (await cli("rev-parse", "HEAD")).trim();

  await cli("switch", "main");
  await cli("merge", "--no-commit", "--no-ff", "discount");
  const reviewed = await status(repo, 0, undefined, signal());
  const tree = await cli("write-tree");

  async function expectRefusal(): Promise<void> {
    expect(await cli("write-tree")).toBe(tree);

    await expect(
      commit(repo, "Merge discount", reviewed.indexToken!, signal()),
    ).rejects.toMatchObject({
      code: "conflict",
    });

    expect((await cli("rev-parse", "HEAD")).trim()).toBe(reviewed.head.oid);
  }

  // Without no-ff, Git would drop the current HEAD from the parents.
  await write(".git/MERGE_MODE", "");
  await expectRefusal();
  await cli("merge", "--quit");
  await expectRefusal();

  const marker = join(repo.gitDir, "MERGE_HEAD");

  await mkdir(marker);
  const unreadable = await status(repo, 0, undefined, signal());

  expect(unreadable.entries).toEqual(reviewed.entries);
  expect(unreadable.indexToken).toBeUndefined();
  await rm(marker, { recursive: true });

  await cli("restore", "--source=HEAD", "--staged", "--worktree", "f");
  await cli("merge", "--no-commit", "--no-ff", "discount");
  await commit(repo, "Merge discount", reviewed.indexToken!, signal());
  expect((await cli("show", "-s", "--format=%P")).trim()).toBe(`${reviewed.head.oid} ${discount}`);
});

test.each([{ duringRebase: false }, { duringRebase: true }])(
  "manual commit detects a cherry-pick ending (during rebase: $duringRebase)",
  async ({ duringRebase }) => {
    const { cli, repo, write } = await divergent();

    async function stagePolicyResolution(): Promise<void> {
      await expect(cli("cherry-pick", "topic")).rejects.toThrow();
      await write("g", "resolved shipping policy\n");
      await cli("add", "g");
    }

    await cli("switch", "topic");
    await cli("commit", "--amend", "--no-edit", "--author", "Reviewer <reviewer@example.test>");
    await cli("switch", "main");
    if (duringRebase) {
      await expect(cli("rebase", "--exec", "false", "HEAD~1")).rejects.toThrow();
    }

    await cli("branch", "CHERRY_PICK_HEAD", "topic");
    await stagePolicyResolution();
    const reviewed = await status(repo, 0, undefined, signal());

    await cli("cherry-pick", "--quit");
    if (duringRebase) {
      expect(reviewed.operation?.kind).toBe("rebase");

      await expect(
        finishOperation(repo, "rebase", reviewed.operation!.token!, "abort", signal()),
      ).rejects.toMatchObject({ code: "conflict", details: { reason: "operation_changed" } });

      expect((await operation(repo)).kind).toBe("rebase");
    }

    await expect(
      commit(repo, "Apply policy", reviewed.indexToken!, signal()),
    ).rejects.toMatchObject({
      code: "conflict",
    });

    expect((await cli("rev-parse", "HEAD")).trim()).toBe(reviewed.head.oid);
    await cli("restore", "--source=HEAD", "--staged", "--worktree", "g");
    await stagePolicyResolution();
    await commit(repo, "Apply policy", reviewed.indexToken!, signal());
    expect((await cli("show", "-s", "--format=%an")).trim()).toBe("Reviewer");
  },
);

test("merge requires the same target and index to abort or continue", async () => {
  const { repo, root, cli, write } = await divergent();

  await expect(cli("merge", "topic")).rejects.toThrow();
  const conflict = await operation(repo);

  expect(conflict).toMatchObject({
    kind: "merge",
    canContinue: false,
    canAbort: true,
    blocked: "conflicts",
  });

  const marker = await readFile(join(repo.gitDir, "MERGE_HEAD"));

  await writeFile(join(repo.gitDir, "MERGE_HEAD"), (await headIdentity(root, signal())).oid!);

  await expect(
    finishOperation(repo, "merge", conflict.token!, "abort", signal()),
  ).rejects.toMatchObject({ code: "conflict" });

  await writeFile(join(repo.gitDir, "MERGE_HEAD"), marker);
  const current = await operation(repo);

  await write("f", "resolved one\n");
  await write("g", "resolved two\n");
  await cli("add", "f", "g");
  const ready = await operation(repo);

  expect(ready.canContinue).toBe(true);
  expect(ready.blocked).toBeUndefined();

  await expect(
    finishOperation(repo, "merge", current.token!, "abort", signal()),
  ).rejects.toMatchObject({ code: "conflict" });

  expect(await cli("show", ":f")).toBe("resolved one\n");
  await write("g", "revised after review\n");
  await cli("add", "g");

  await expect(
    finishOperation(repo, "merge", ready.token!, "continue", signal()),
  ).rejects.toMatchObject({ code: "conflict" });

  expect(await cli("show", ":g")).toBe("revised after review\n");
  const reviewed = await operation(repo);

  for (const marker of ["MERGE_MSG", "MERGE_HEAD"]) {
    const path = join(repo.gitDir, marker);
    const contents = await readFile(path);

    await rm(path);
    await mkdir(path);

    await expect(
      finishOperation(repo, "merge", reviewed.token!, "continue", signal()),
    ).rejects.toMatchObject({ code: "io_error", message: expect.stringContaining(marker) });

    await rm(path, { recursive: true });
    await writeFile(path, contents);
  }

  await write(".git/MERGE_MSG", "Revised merge message\n");

  await expect(
    finishOperation(repo, "merge", reviewed.token!, "continue", signal()),
  ).rejects.toMatchObject({ code: "conflict", details: { reason: "operation_changed" } });

  const revised = await operation(repo);

  await finishOperation(repo, "merge", revised.token!, "continue", signal());

  expect(await cli("show", "-s", "--format=%s")).toBe("Revised merge message\n");
  expect((await status(repo, 0, undefined, signal())).operation).toBeUndefined();
  expect(await cli("show", "HEAD:g")).toBe("revised after review\n");
});

test("a successful continue returns Git output even if the index is now unreadable", async (): Promise<void> => {
  const { repo, cli, write } = await divergent();

  await expect(cli("merge", "topic")).rejects.toThrow();
  await write("f", "resolved one\n");
  await write("g", "resolved two\n");
  await cli("add", "f", "g");
  const ready: GitOperation = await operation(repo);
  const indexPath: string = join(repo.gitDir, "index");
  const mergedIndex: Buffer = await readFile(indexPath);

  await writeFile(
    join(repo.gitDir, "hooks/post-commit"),
    `#!/bin/sh
echo merge-hook >&2
echo unreadable > .git/index
`,
    { mode: 0o755 },
  );

  try {
    await expect(
      finishOperation(repo, "merge", ready.token!, "continue", signal()),
    ).resolves.toMatchObject({ stderr: expect.stringContaining("merge-hook"), truncated: false });
  } finally {
    await writeFile(indexPath, mergedIndex);
  }

  expect((await cli("rev-list", "--parents", "-n1", "HEAD")).trim().split(" ")).toHaveLength(3);
  expect((await status(repo, 0, undefined, signal())).operation).toBeUndefined();
});

// Git 2.25 uses the apply backend with --whitespace but does not accept --apply yet.
const rebaseBackends = [
  { name: "merge", option: "--merge" },
  { name: "apply", option: "--whitespace=nowarn" },
];

test.each(rebaseBackends)(
  "rebase ($name) rejects actions for a different original branch or tip at the same conflict",
  async ({ option }) => {
    const { repo, cli, write } = await divergent();

    async function startAndResolveFirstConflict(): Promise<GitOperation> {
      await expect(cli("rebase", option, "main")).rejects.toThrow();
      await write("f", "resolved one\n");
      await cli("add", "f");
      const ready = await operation(repo);

      expect(ready).toMatchObject({ kind: "rebase", canContinue: true });

      return ready;
    }

    await cli("switch", "topic");
    const reviewed = await startAndResolveFirstConflict();
    const tree = await cli("write-tree");

    async function expectRefusal(): Promise<void> {
      await startAndResolveFirstConflict();
      expect(await cli("write-tree")).toBe(tree);

      for (const action of ["continue", "abort"] as const) {
        await expect(
          finishOperation(repo, "rebase", reviewed.token!, action, signal()),
        ).rejects.toMatchObject({ code: "conflict", details: { reason: "operation_changed" } });
      }

      expect(await cli("write-tree")).toBe(tree);
      await cli("rebase", "--abort");
    }

    await cli("rebase", "--abort");
    await cli("switch", "-c", "sibling");
    await expectRefusal();
    await cli("switch", "topic");
    await write("notes", "new work\n");
    await cli("add", "notes");
    await cli("commit", "-m", "Add notes");
    await expectRefusal();
  },
);

test.each(rebaseBackends)(
  "ordinary rebase ($name) can continue through consecutive conflicts",
  async ({ option }) => {
    const { repo, cli, write } = await divergent();

    await cli("switch", "topic");

    await expect(cli("rebase", option, "main")).rejects.toThrow();

    const first = await operation(repo);

    expect(first).toMatchObject({ kind: "rebase", blocked: "conflicts" });
    await write("f", "resolved one\n");
    await cli("add", "f");
    const ready = await operation(repo);

    expect(ready.canContinue).toBe(true);
    expect(ready.blocked).toBeUndefined();

    await expect(
      finishOperation(repo, "rebase", ready.token!, "continue", signal()),
    ).rejects.toMatchObject({ outcome: "partial", result: { operationAfter: { kind: "rebase" } } });

    const second = await operation(repo);

    expect(second.token).not.toBe(first.token);

    await expect(
      finishOperation(repo, "rebase", first.token!, "abort", signal()),
    ).rejects.toMatchObject({ code: "conflict" });

    await write("g", "resolved two\n");
    await cli("add", "g");
    const resolved = await operation(repo);

    await finishOperation(repo, "rebase", resolved.token!, "continue", signal());
    expect((await status(repo, 0, undefined, signal())).operation).toBeUndefined();
  },
);

test("special rebase steps disable only continue and custom comments are honored", async () => {
  const { repo, root, cli, write } = await divergent();

  await cli("config", "core.commentChar", ";");
  await cli("switch", "topic");
  await expect(cli("rebase", "--merge", "main")).rejects.toThrow();
  const todo = join(repo.gitDir, "rebase-merge/git-rebase-todo");
  const original = await readFile(todo, "utf8");

  await writeFile(
    todo,
    " \t; comment\r\n" + original.replace(/^pick /gm, "\tp ").replace(/\n/g, "\r\n"),
  );

  const ordinary = await operation(repo);

  expect(ordinary.blocked).toBe("conflicts");
  const customTodo = await readFile(todo);

  await writeFile(todo, original + "exec true\n");
  const conflicted = await status(repo, 0, undefined, signal());

  expect(conflicted.hasConflicts).toBe(true);

  expect(conflicted.operation).toMatchObject({
    kind: "rebase",
    canContinue: false,
    canAbort: true,
    reason: "This rebase contains special steps; continue in the terminal",
  });

  expect(conflicted.operation?.token).not.toBe(ordinary.token);
  expect(conflicted.operation?.blocked).toBeUndefined();
  await writeFile(todo, customTodo);
  await write("f", "resolved\n");
  await cli("add", "f");
  const ready = await operation(repo);

  expect(ready.canContinue).toBe(true);
  expect(ready.blocked).toBeUndefined();

  await writeFile(todo, "");
  expect((await operation(repo)).canContinue).toBe(true);

  await expect(
    finishOperation(repo, "rebase", ready.token!, "continue", signal()),
  ).rejects.toMatchObject({ code: "conflict", details: { reason: "operation_changed" } });

  await writeFile(todo, original + "exec true\n");
  const special = await operation(repo);

  expect(special).toMatchObject({ kind: "rebase", canContinue: false, canAbort: true });
  expect(special.blocked).toBeUndefined();
  expect(special.token).not.toBe(ready.token);

  await expect(
    finishOperation(repo, "rebase", special.token!, "continue", signal()),
  ).rejects.toMatchObject({ code: "conflict" });

  await finishOperation(repo, "rebase", special.token!, "abort", signal());
  expect((await headIdentity(root, signal())).symbolicRef).toBe("refs/heads/topic");
  expect((await status(repo, 0, undefined, signal())).operation).toBeUndefined();
});

test("a hook diagnostic alone does not establish progress after rebase fails", async () => {
  const { repo, cli, write } = await divergent();

  await cli("switch", "topic");
  await expect(cli("rebase", "--merge", "main")).rejects.toThrow();
  await write("f", "resolved\n");
  await cli("add", "f");
  const reviewed = await operation(repo);
  const hooks = join(repo.gitDir, "hooks");

  await mkdir(hooks, { recursive: true });

  await writeFile(
    join(hooks, "prepare-commit-msg"),
    `#!/bin/sh
echo rejected > .git/rebase-merge/last-review
exit 1
`,
    { mode: 0o755 },
  );

  await expect(
    finishOperation(repo, "rebase", reviewed.token!, "continue", signal()),
  ).rejects.toMatchObject({ outcome: "unknown" });

  expect(await readFile(join(repo.gitDir, "rebase-merge/last-review"), "utf8")).toBe("rejected\n");
});

test("oversized rebase metadata is reported without enabling an unverified operation", async () => {
  const { repo, cli } = await divergent();

  await cli("switch", "topic");
  await expect(cli("rebase", "--merge", "main")).rejects.toThrow();

  await writeFile(
    join(repo.gitDir, "rebase-merge/git-rebase-todo"),
    `#${"x".repeat(128 * 1024)}\n`,
  );

  const unknown = await operation(repo);

  expect(unknown.token).toBeUndefined();
  expect(unknown.blocked).toBeUndefined();

  expect(unknown).toMatchObject({
    kind: "unknown",
    canContinue: false,
    canAbort: false,
    reason: expect.stringContaining("contains a line exceeding"),
  });
});

test("remote choices contain only names even with multiple URLs", async () => {
  const { repo, cli, home } = await setup();

  expect(await readRemotes(repo, signal())).toEqual({ remotes: [] });

  await cli("remote", "add", "副本", join(home, "mirror.git"));
  await cli("remote", "add", "origin", join(home, "origin.git"));
  await cli("config", "--add", "remote.origin.url", join(home, "alternate.git"));
  await cli("config", "remote.origin.pushurl", join(home, "publish.git"));

  expect(await readRemotes(repo, signal())).toEqual({ remotes: ["origin", "副本"] });
});

test("cherry-pick abort verifies where the sequence started, even at the same conflict", async () => {
  const { repo, cli, write, first, second } = await divergent();
  const start = (await cli("rev-parse", "HEAD")).trim();

  await write("notes", "work to keep\n");
  await cli("add", "notes");
  await cli("commit", "-m", "Keep these notes");
  const keep = (await cli("rev-parse", "HEAD")).trim();

  await expect(cli("cherry-pick", "--ff", first, second)).rejects.toThrow();
  const reviewed = await operation(repo);
  const conflict = await cli("ls-files", "--stage");

  await cli("cherry-pick", "--abort");
  await cli("reset", "--hard", start);
  await expect(cli("cherry-pick", "--ff", keep, first, second)).rejects.toThrow();
  expect((await cli("rev-parse", "HEAD")).trim()).toBe(keep);
  expect(await cli("ls-files", "--stage")).toBe(conflict);
  expect(await operation(repo)).toMatchObject({ kind: "cherry-pick", canAbort: true });

  await expect(
    finishOperation(repo, "cherry-pick", reviewed.token!, "abort", signal()),
  ).rejects.toMatchObject({ code: "conflict", details: { reason: "operation_changed" } });

  expect(await cli("show", "HEAD:notes")).toBe("work to keep\n");
  expect(await cli("ls-files", "--stage")).toBe(conflict);
});

test.each(["cherry-pick", "revert", "am"] as const)(
  "%s refuses to continue a different sequence after the same staged resolution",
  async (kind) => {
    const { repo, root, cli, write, first, second } = await divergent();

    await cli("switch", "topic");
    await cli("commit", "--amend", "-m", "Revised follow-up");
    await cli("switch", "main");

    async function resolveFirstStep(followUp: string): Promise<void> {
      if (kind === "am") {
        const input = await cli("format-patch", "--stdout", `${first}^..${followUp}`);

        await expect(gitWrite(root, ["am", "--3way"], signal(), { input })).rejects.toThrow();
      } else {
        await expect(cli(kind, first, followUp)).rejects.toThrow();
      }

      await write("f", "resolved\n");
      await cli("add", "f");
    }

    await resolveFirstStep(second);
    const reviewed = await operation(repo);

    expect(reviewed).toMatchObject({ kind, canContinue: true });

    const tree = await cli("write-tree");
    const head = await cli("rev-parse", "HEAD");

    await cli(kind, "--abort");
    await resolveFirstStep("topic");
    expect(await operation(repo)).toMatchObject({ kind, canContinue: true });
    expect(await cli("write-tree")).toBe(tree);

    await expect(
      finishOperation(repo, kind, reviewed.token!, "continue", signal()),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "operation_changed" } });

    expect(await cli("rev-parse", "HEAD")).toBe(head);
    expect(await cli("write-tree")).toBe(tree);
  },
);

test("sequencer-only cherry-pick remains actionable after a manual conflict commit", async () => {
  const { repo, cli, write, first, second } = await divergent();

  await expect(cli("cherry-pick", first, second)).rejects.toThrow();
  expect((await operation(repo)).kind).toBe("cherry-pick");
  await write("f", "resolved\n");
  await cli("add", "f");
  await cli("commit", "--no-edit");

  await expect(readFile(join(repo.gitDir, "CHERRY_PICK_HEAD"))).rejects.toMatchObject({
    code: "ENOENT",
  });

  const sequence = await operation(repo);

  expect(sequence).toMatchObject({ kind: "cherry-pick", canContinue: true });

  await expect(
    finishOperation(repo, "cherry-pick", sequence.token!, "continue", signal()),
  ).rejects.toMatchObject({ outcome: "partial" });

  const next = await operation(repo);

  await finishOperation(repo, "cherry-pick", next.token!, "abort", signal());
  expect((await status(repo, 0, undefined, signal())).operation).toBeUndefined();
});

test("am and revert native conflict state can be resolved or aborted", async () => {
  const { repo, root, cli, write, first, second } = await divergent();
  const otherPatch = await cli("format-patch", "-1", "--stdout", second);

  await expect(gitWrite(root, ["am", "--3way"], signal(), { input: otherPatch })).rejects.toThrow();
  const otherAm = await operation(repo);
  const head = await headIdentity(root, signal());

  await cli("update-ref", "ORIG_HEAD", "HEAD^");

  await expect(
    finishOperation(repo, "am", otherAm.token!, "abort", signal()),
  ).rejects.toMatchObject({ code: "conflict", details: { reason: "operation_changed" } });

  expect(await headIdentity(root, signal())).toEqual(head);
  await cli("update-ref", "ORIG_HEAD", "HEAD");
  await finishOperation(repo, "am", otherAm.token!, "abort", signal());
  const patch = await cli("format-patch", "-1", "--stdout", first);

  await expect(gitWrite(root, ["am", "--3way"], signal(), { input: patch })).rejects.toThrow();
  const am = await operation(repo);

  expect(am.kind).toBe("am");
  expect(await headIdentity(root, signal())).toEqual(head);
  expect(am.token).not.toBe(otherAm.token);
  await write("f", "resolved am\n");
  await cli("add", "f");
  const resolved = await operation(repo);

  await finishOperation(repo, "am", resolved.token!, "continue", signal());
  expect((await status(repo, 0, undefined, signal())).operation).toBeUndefined();
  await expect(cli("revert", "--no-edit", first)).rejects.toThrow();
  const revert = await operation(repo);

  expect(revert.kind).toBe("revert");
  await finishOperation(repo, "revert", revert.token!, "abort", signal());
  expect((await status(repo, 0, undefined, signal())).operation).toBeUndefined();
});

test("fetch pull push reuse local remotes and pull strategy; queued HEAD identity includes the ref", async () => {
  const { repo, root, home, cli, write } = await setup();

  const bare = join(home, "remote.git");
  const other = join(home, "other");

  await exec("git", ["init", "--bare", bare]);
  await exec("git", ["--git-dir", bare, "symbolic-ref", "HEAD", "refs/heads/main"]);
  await cli("remote", "add", "origin", bare);
  await cli("push", "-u", "origin", "main");
  await exec("git", ["clone", bare, other]);
  const remote = async (...args: string[]) => (await exec("git", args, { cwd: other })).stdout;

  await remote("config", "user.name", "Other");
  await remote("config", "user.email", "other@example.test");

  await writeFile(join(other, "remote-only"), "remote\n");
  await remote("add", ".");
  await remote("commit", "-m", "remote");
  await remote("push");
  await syncRemote(repo, { kind: "fetch", remote: "origin" }, signal());

  expect((await cli("rev-parse", "origin/main")).trim()).toBe(
    (await remote("rev-parse", "HEAD")).trim(),
  );

  await write("local-only", "local\n");
  await cli("add", ".");
  await cli("commit", "-m", "local");
  await cli("config", "pull.rebase", "false");

  await syncRemote(
    repo,
    { kind: "pull", expectedHead: await headIdentity(root, signal()) },
    signal(),
  );

  expect((await cli("rev-list", "--parents", "-n1", "HEAD")).trim().split(" ")).toHaveLength(3);
  const expected = await headIdentity(root, signal());

  await cli("switch", "-c", "same-oid");

  await expect(
    syncRemote(repo, { kind: "push", expectedHead: expected }, signal()),
  ).rejects.toMatchObject({ code: "conflict" });

  await cli("switch", "main");

  const pushed = await syncRemote(
    repo,
    { kind: "push", expectedHead: await headIdentity(root, signal()) },
    signal(),
  );

  expect(pushed.stdout).toContain("Done");

  expect((await exec("git", ["--git-dir", bare, "rev-parse", "main"])).stdout.trim()).toBe(
    (await headIdentity(root, signal())).oid,
  );
});

interface FirstPushCase {
  name: string;
  remote?: string;
  settings?: Record<string, string>;
  autoSetup: boolean;
}

test.each<FirstPushCase>([
  { name: "one remote without an explicit push target", remote: "publish", autoSetup: true },
  {
    name: "a separate push URL and rebase on upstream setup",
    settings: {
      "remote.origin.pushURL": "origin backup",
      "branch.autoSetupRebase": "always",
      "branch.topic.rebase": "false",
    },
    autoSetup: true,
  },
  { name: "push.default=current", settings: { "push.default": "current" }, autoSetup: true },
  { name: "push.default=upstream", settings: { "push.default": "upstream" }, autoSetup: true },
  {
    name: "a push path starting with the remote name",
    settings: { "branch.topic.pushRemote": "origin backup" },
    autoSetup: false,
  },
  {
    name: "two remotes",
    settings: { "remote.backup.url": "origin backup" },
    autoSetup: false,
  },
  {
    name: "two URLs on the same remote",
    settings: { "remote.origin.url": "origin backup" },
    autoSetup: false,
  },
  {
    name: "automatic setup disabled in the repository despite GIT_CONFIG",
    settings: { "push.autoSetupRemote": "false" },
    autoSetup: false,
  },
  {
    name: "an upstream with a different branch name",
    settings: { "branch.topic.remote": "origin", "branch.topic.merge": "refs/heads/main" },
    autoSetup: false,
  },
])(
  "first push matches native Git with $name",
  async ({ remote = "origin", settings = {}, autoSetup }): Promise<void> => {
    const { root, home, cli, repo } = await setup();
    const reference: string = join(home, "reference");
    const destinations: string[] = ["publish.git", "origin backup"];

    await cli("switch", "-c", "topic");
    for (const destination of destinations) {
      await cli("init", "--bare", destination);
    }

    await cli("remote", "add", remote, "publish.git");
    for (const [key, value] of Object.entries(settings)) {
      await cli("config", "--add", key, value);
    }

    // Relative URLs keep each copy's push inside its own set of bare repositories.
    await cp(root, reference, { recursive: true });
    const expectedHead: HeadIdentity = await headIdentity(root, signal());
    const override: string[] = autoSetup ? ["-c", "push.autoSetupRemote=true"] : [];

    vi.stubEnv("GIT_CONFIG", join(home, "unrelated-config"));

    const [native, agent] = await Promise.allSettled([
      cli("-C", reference, ...override, "push"),
      syncRemote(repo, { kind: "push", expectedHead }, signal()),
    ]);

    vi.stubEnv("GIT_CONFIG", undefined);
    expect(agent.status).toBe(native.status);
    if (agent.status === "rejected") {
      expect(agent.reason).toMatchObject({ result: { exitCode: expect.any(Number) } });
    }

    for (const destination of destinations) {
      const refs: string[] = ["--git-dir", destination, "for-each-ref"];

      expect(await cli(...refs)).toBe(await cli("-C", reference, ...refs));
    }

    const config: string[] = ["config", "--local", "--list"];

    expect(await cli(...config)).toBe(await cli("-C", reference, ...config));
  },
);

test("native pull updates the index and worktree when fetch advances the current branch", async (): Promise<void> => {
  const { root, home, cli, write, repo } = await setup();
  const original = await headIdentity(root, signal());
  const remote = join(home, "upstream.git");

  await write("f", "updated upstream\n");
  await cli("commit", "-am", "upstream");
  const fetched = await headIdentity(root, signal());

  await cli("clone", "--bare", root, remote);
  await cli("reset", "--hard", original.oid!);
  await cli("remote", "add", "origin", remote);
  await cli("config", "remote.origin.fetch", "refs/heads/main:refs/heads/main");
  await cli("config", "branch.main.remote", "origin");
  await cli("config", "branch.main.merge", "refs/heads/main");

  await syncRemote(repo, { kind: "pull", expectedHead: original }, signal());

  expect(await headIdentity(root, signal())).toEqual(fetched);
  expect(await cli("show", ":f")).toBe("updated upstream\n");
  expect(await readFile(join(root, "f"), "utf8")).toBe("updated upstream\n");
});

async function prepareFastForwardPull(): Promise<{
  root: string;
  repo: Repo;
  cli: (...args: string[]) => Promise<string>;
  expectedHead: Awaited<ReturnType<typeof headIdentity>>;
}> {
  const { root, repo, cli, write } = await setup();
  const expectedHead = await headIdentity(root, signal());

  await cli("switch", "-c", "upstream");
  await write("f", "from upstream\n");
  await cli("commit", "-am", "update");
  await cli("switch", "main");
  await cli("branch", "--set-upstream-to=upstream");

  return { root, repo, cli, expectedHead };
}

test.runIf(process.platform === "win32")(
  "status and pull can each start a file system monitor and finish while it is running",
  async (context): Promise<void> => {
    const { root, repo, cli, expectedHead } = await prepareFastForwardPull();
    const builtins = await cli("--list-cmds=builtins");

    if (!builtins.includes("fsmonitor--daemon")) {
      context.skip("This Git version predates the built-in file system monitor");
    }

    await cli("config", "core.fsmonitor", "true");

    try {
      await status(repo, 0, undefined, context.signal);
      await cli("fsmonitor--daemon", "status");
      await cli("fsmonitor--daemon", "stop");

      await syncRemote(repo, { kind: "pull", expectedHead }, context.signal);
      await cli("fsmonitor--daemon", "status");
      expect(await readFile(join(root, "f"), "utf8")).toBe("from upstream\n");
    } finally {
      await cli("fsmonitor--daemon", "stop");
    }
  },
  15_000,
);

// The detached Git process leads its Unix process group, including the merge and its hook.
test.skipIf(process.platform === "win32")(
  "a late cancellation preserves a successful pull while the hook holds the output pipes",
  async (): Promise<void> => {
    const { root, repo, expectedHead } = await prepareFastForwardPull();
    const hook = join(repo.gitDir, "hooks/post-merge");

    await writeFile(
      hook,
      `#!/bin/sh
pull_pid=$(ps -p $$ -o pgid= | tr -d ' ')
(
  while kill -0 "$pull_pid" 2>/dev/null; do
    sleep 0.02
  done
  touch .git/pull-exited
  sleep 2
) &
`,
      { mode: 0o755 },
    );

    const controller = new AbortController();
    const pulling = syncRemote(repo, { kind: "pull", expectedHead }, controller.signal);

    await vi.waitFor(() => readFile(join(repo.gitDir, "pull-exited")));
    controller.abort(new AppError("cancelled", "Cancel after Git exited"));
    await expect(pulling).resolves.toMatchObject({ truncated: true });
    expect(await readFile(join(root, "f"), "utf8")).toBe("from upstream\n");
  },
);

// A hook can hand its work to a child after the Git leader has exited.
test.skipIf(process.platform === "win32")(
  "cancelled pull waits for the process started by a hook's TERM handler",
  async (): Promise<void> => {
    const { repo, expectedHead } = await prepareFastForwardPull();
    const hook = join(repo.gitDir, "hooks/post-merge");

    await writeFile(
      hook,
      `#!/bin/sh
exec >/dev/null 2>&1
finish() {
  trap '' TERM
  (sleep 0.1 && echo finished >.git/child-result) &
  exit 0
}
trap finish TERM
touch .git/hook-running
sleep 10
`,
      { mode: 0o755 },
    );

    const controller = new AbortController();
    const pulling = syncRemote(repo, { kind: "pull", expectedHead }, controller.signal);

    await vi.waitFor(() => readFile(join(repo.gitDir, "hook-running")));
    controller.abort(new AppError("cancelled", "Cancel during post-merge"));
    await expect(pulling).rejects.toMatchObject({ code: "cancelled", outcome: "unknown" });
    expect(await readFile(join(repo.gitDir, "child-result"), "utf8")).toBe("finished\n");
  },
);
