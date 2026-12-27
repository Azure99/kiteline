import { afterEach, assert, beforeEach, expect, test, vi } from "vitest";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  AppError,
  type GitComparison,
  type GitDiffFile,
  type GitDiff,
  type GitDiffSource,
  type Repo,
} from "@kiteline/shared/protocol";
import { compare } from "../src/git/compare.js";
import { readDiff, readDiffFiles } from "../src/git/diff.js";
import { Repositories } from "../src/git/repos.js";
import { agentLimits } from "../src/limits.js";
import { MetadataStore } from "../src/metadata.js";
import { testConfig } from "./support/config.js";
import { gitRepoFixture, isolateGitEnvironment, workspaceFixture } from "./support/git.js";

interface ComparisonFixture {
  root: string;
  cli: Awaited<ReturnType<typeof gitRepoFixture>>;
  repo: Repo;
}

const temporaryDirectories: string[] = [];
const repositories: Repositories[] = [];
const signal = (): AbortSignal => new AbortController().signal;

beforeEach(async (): Promise<void> => {
  temporaryDirectories.push(await isolateGitEnvironment());
});

afterEach(async (): Promise<void> => {
  for (const repository of repositories.splice(0)) {
    await repository.close();
  }

  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }

  vi.unstubAllEnvs();
});

async function setup(): Promise<ComparisonFixture> {
  const home = await mkdtemp(join(tmpdir(), "kiteline-git-compare-"));

  temporaryDirectories.push(home);
  const root = join(home, "project");

  await mkdir(root);
  const cli = await gitRepoFixture(root);
  const metadata = new MetadataStore(testConfig(home), (): void => {});
  const { repos, repo } = await workspaceFixture(root, metadata);

  repositories.push(repos);

  return { root, cli, repo };
}

async function createBareRemoteAndFetch({
  checkout,
  remoteName,
  remoteBranches,
  fetchRefspec,
}: {
  checkout: ComparisonFixture;
  remoteName: string;
  remoteBranches: string[];
  fetchRefspec?: string;
}): Promise<void> {
  const { cli } = checkout;
  const remoteRoot = await mkdtemp(join(tmpdir(), "kiteline-git-remote-"));

  temporaryDirectories.push(remoteRoot);
  await cli("init", "--bare", remoteRoot);
  for (const branch of remoteBranches) {
    await cli("push", remoteRoot, `HEAD:refs/heads/${branch}`);
  }

  await cli("remote", "add", remoteName, remoteRoot);
  if (fetchRefspec !== undefined) {
    await cli("config", `remote.${remoteName}.fetch`, fetchRefspec);
  }

  await cli("fetch", remoteName);
}

function fromMergeBase(comparison: GitComparison): GitDiffSource {
  assert(comparison.mergeBaseOid);

  return { side: "compare", baseOid: comparison.mergeBaseOid, tipOid: comparison.tipOid };
}

function nameStatusRecords(files: GitDiffFile[]): string {
  return files
    .map((file: GitDiffFile): string => {
      if (file.oldPath !== undefined) {
        return `${file.status}\0${file.oldPath}\0${file.path}\0`;
      }

      return `${file.status}\0${file.path}\0`;
    })
    .join("");
}

test("comparison matches merge-base Git output across committed, staged, working and untracked changes", async (): Promise<void> => {
  const { root, cli, repo } = await setup();
  const originalFiles = ["committed.txt", "staged.txt", "unstaged.txt", "old name.txt", "gone.txt"];

  for (const path of originalFiles) {
    await writeFile(join(root, path), `${path} original\n`);
  }

  await cli("add", ".");
  await cli("commit", "-m", "shared base");
  const mergeBaseOid = (await cli("rev-parse", "HEAD")).stdout.trim();

  await cli("switch", "-c", "feature");
  await writeFile(join(root, "committed.txt"), "committed output\n");
  await rename(join(root, "old name.txt"), join(root, "renamed 中文.txt"));
  await rm(join(root, "gone.txt"));
  await cli("add", "-A");
  await cli("commit", "-m", "branch output");
  await cli("switch", "main");
  await writeFile(join(root, "main-only.txt"), "main advanced\n");
  await cli("add", ".");
  await cli("commit", "-m", "advance main");
  await cli("switch", "feature");
  await writeFile(join(root, "staged.txt"), "staged output\n");
  await cli("add", "staged.txt");
  await writeFile(join(root, "unstaged.txt"), "working output\n");
  await writeFile(join(root, "untracked.txt"), "new output\n");

  const result = await compare({ repo, signal: signal() });

  expect(result).toMatchObject({
    defaultBaseRef: "refs/heads/main",
    baseRef: "refs/heads/main",
    headOid: (await cli("rev-parse", "HEAD")).stdout.trim(),
    mergeBaseOid,
  });

  expect(result.bases).toEqual([
    { ref: "refs/heads/feature", name: "feature" },
    { ref: "refs/heads/main", name: "main" },
  ]);

  const source: GitDiffSource = fromMergeBase(result);
  const { files } = await readDiffFiles(repo, source, { offset: 0 }, signal());
  const tracked = (await cli("diff", "--name-status", "-M", "-z", mergeBaseOid)).stdout;
  const untracked = (await cli("ls-files", "--others", "--exclude-standard", "-z")).stdout;

  expect(nameStatusRecords(files.filter((file) => file.status !== "?"))).toBe(
    tracked.replace(/(^|\0)R\d+(?=\0)/g, "$1R"),
  );

  expect(
    files
      .filter((file) => file.status === "?")
      .map((file) => file.path + "\0")
      .join(""),
  ).toBe(untracked);

  expect(files).not.toContainEqual(expect.objectContaining({ path: "main-only.txt" }));
  for (const expected of [
    { path: "committed.txt", status: "M", patchText: "+committed output" },
    { path: "staged.txt", status: "M", patchText: "+staged output" },
    { path: "unstaged.txt", status: "M", patchText: "+working output" },
    { path: "gone.txt", status: "D", patchText: "-gone.txt original" },
  ]) {
    const diff = await readDiff(
      repo,
      source,
      { path: expected.path, status: expected.status },
      signal(),
    );

    expect(diff.patch).toContain(expected.patchText);
  }

  expect(
    (await readDiff(repo, source, { path: "untracked.txt", status: "?" }, signal())).patch,
  ).toContain("+new output");

  expect(
    (
      await readDiff(
        repo,
        source,
        { path: "renamed 中文.txt", oldPath: "old name.txt", status: "R" },
        signal(),
      )
    ).summary,
  ).toMatchObject({ path: "renamed 中文.txt", oldPath: "old name.txt", status: "R" });
});

test("default comparison base prefers origin, other remote HEADs, remote main/master, then local main/master", async (): Promise<void> => {
  const checkout = await setup();
  const { cli, repo } = checkout;

  await cli("commit", "--allow-empty", "-m", "base");
  await cli("switch", "-c", "feature");
  for (const remoteName of ["z-upstream", "fork", "origin"]) {
    await createBareRemoteAndFetch({
      checkout,
      remoteName,
      remoteBranches: ["main", "master", "trunk"],
    });

    await cli(
      "symbolic-ref",
      `refs/remotes/${remoteName}/HEAD`,
      `refs/remotes/${remoteName}/trunk`,
    );
  }

  await cli("branch", "master");

  expect((await compare({ repo, signal: signal() })).baseRef).toBe("refs/remotes/origin/trunk");

  await cli("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");

  expect((await compare({ repo, signal: signal() })).baseRef).toBe("refs/remotes/origin/main");

  await cli("update-ref", "-d", "refs/remotes/origin/main");

  expect((await compare({ repo, signal: signal() })).baseRef).toBe("refs/remotes/origin/master");

  await cli("update-ref", "-d", "refs/remotes/origin/master");

  expect((await compare({ repo, signal: signal() })).baseRef).toBe("refs/remotes/fork/trunk");

  await cli("symbolic-ref", "--delete", "refs/remotes/fork/HEAD");

  expect((await compare({ repo, signal: signal() })).baseRef).toBe("refs/remotes/z-upstream/trunk");

  await cli("symbolic-ref", "--delete", "refs/remotes/z-upstream/HEAD");

  expect((await compare({ repo, signal: signal() })).baseRef).toBe("refs/remotes/fork/main");

  await cli("update-ref", "-d", "refs/remotes/fork/main");

  expect((await compare({ repo, signal: signal() })).baseRef).toBe("refs/remotes/z-upstream/main");

  await cli("update-ref", "-d", "refs/remotes/z-upstream/main");

  expect((await compare({ repo, signal: signal() })).baseRef).toBe("refs/remotes/fork/master");

  await cli("update-ref", "-d", "refs/remotes/fork/master");

  expect((await compare({ repo, signal: signal() })).baseRef).toBe(
    "refs/remotes/z-upstream/master",
  );

  await cli("update-ref", "-d", "refs/remotes/z-upstream/master");
  expect((await compare({ repo, signal: signal() })).baseRef).toBe("refs/heads/main");
  await cli("branch", "-d", "main");
  expect((await compare({ repo, signal: signal() })).baseRef).toBe("refs/heads/master");
}, 15_000);

test("a remote topic/main branch remains selectable without becoming the default", async (): Promise<void> => {
  const checkout = await setup();
  const { cli, repo } = checkout;

  await cli("commit", "--allow-empty", "-m", "base");

  await createBareRemoteAndFetch({
    checkout,
    remoteName: "origin",
    remoteBranches: ["topic/main"],
  });

  const comparison = await compare({ repo, signal: signal() });

  expect(comparison.baseRef).toBeUndefined();
  expect(comparison.defaultBaseRef).toBeUndefined();

  expect(comparison.bases).toEqual([
    { ref: "refs/heads/main", name: "main" },
    { ref: "refs/remotes/origin/topic/main", name: "origin/topic/main" },
  ]);

  expect(
    (
      await compare({
        repo,
        base: { ref: "refs/remotes/origin/topic/main" },
        signal: signal(),
      })
    ).baseRef,
  ).toBe("refs/remotes/origin/topic/main");
});

test("default remote names retain their priority across path prefixes and Unicode", async (): Promise<void> => {
  const { cli, repo }: ComparisonFixture = await setup();
  const priority: string[] = ["team", "team-aux", "team/group", "\u{10000}", "\uE000"];

  await cli("commit", "--allow-empty", "-m", "base");

  for (const remote of priority) {
    // Newer Git can read overlapping remote names but refuses to add them via "remote add".
    await cli("config", `remote.${remote}.url`, ".");
    await cli("update-ref", `refs/remotes/${remote}/main`, "HEAD");
  }

  await cli("update-ref", "refs/remotes/team/group/topic/main", "HEAD");

  for (const remote of priority) {
    const ref: string = `refs/remotes/${remote}/main`;
    const result: GitComparison = await compare({ repo, signal: signal() });

    expect(result.defaultBaseRef).toBe(ref);
    await cli("update-ref", "-d", ref);
  }

  expect((await compare({ repo, signal: signal() })).defaultBaseRef).toBeUndefined();
});

test("a configured remote still matches when other remote names extend into /master", async (): Promise<void> => {
  const { cli, repo }: ComparisonFixture = await setup();

  await cli("commit", "--allow-empty", "-m", "base");
  for (const remote of ["fork", "fork/m", "fork/ma", "fork/mas", "fork/mast", "fork/maste"]) {
    await cli("config", `remote.${remote}.url`, ".");
  }

  await cli("update-ref", "refs/remotes/fork/master", "HEAD");
  // "team" has the same length as "fork". Its main would outrank master if it were configured.
  await cli("update-ref", "refs/remotes/team/main", "HEAD");
  const result: GitComparison = await compare({ repo, signal: signal() });

  expect(result.defaultBaseRef).toBe("refs/remotes/fork/master");
});

// A long clone origin can make every tracking ref too long to pass back to the RPC.
test.skipIf(process.platform !== "linux")(
  "a menu with oversized tracking branches stays truncated and a valid default still wins",
  async (): Promise<void> => {
    const { cli, root }: ComparisonFixture = await setup();
    const home: string = await mkdtemp(join(tmpdir(), "kiteline-git-oversized-"));
    const clone: string = join(home, "clone");

    temporaryDirectories.push(home);
    await cli("commit", "--allow-empty", "-m", "shared base");
    const original: string = (await cli("rev-parse", "HEAD")).stdout.trim();

    await cli("symbolic-ref", "HEAD", "refs/heads/unborn");
    const segment: string = "integration-review/";
    const refLimit: number = 4096;
    const remote: string = segment.repeat(Math.ceil(refLimit / segment.length)) + "upstream";

    await cli("clone", "--no-local", "--origin", remote, root, clone);
    await cli("-C", clone, "checkout", "-b", "working", original);

    const metadata: MetadataStore = new MetadataStore(testConfig(home), (): void => {});
    const { repos, repo } = await workspaceFixture(clone, metadata);

    repositories.push(repos);

    expect(await compare({ repo, signal: signal() })).toEqual({
      headOid: original,
      bases: [{ ref: "refs/heads/working", name: "working" }],
      basesTruncated: true,
    });

    await cli("-C", clone, "branch", "master");
    const fallback: GitComparison = await compare({ repo, signal: signal() });

    expect(fallback).toMatchObject({
      bases: [
        { ref: "refs/heads/master", name: "master" },
        { ref: "refs/heads/working", name: "working" },
      ],
      basesTruncated: true,
      defaultBaseRef: "refs/heads/master",
      baseRef: "refs/heads/master",
    });
  },
);

test.each(["team/upstream", "origin/topic"])(
  "default remote branches use the complete configured remote name %s",
  async (remoteName: string): Promise<void> => {
    const checkout = await setup();
    const { cli, repo } = checkout;

    await cli("commit", "--allow-empty", "-m", "base");

    await createBareRemoteAndFetch({
      checkout,
      remoteName,
      remoteBranches: ["main", "topic/main"],
    });

    expect((await compare({ repo, signal: signal() })).baseRef).toBe(
      `refs/remotes/${remoteName}/main`,
    );
  },
);

test.each([
  {
    fetch: "+refs/heads/topic/main:refs/remotes/origin/main",
    branch: "topic/main",
    ref: "refs/remotes/origin/main",
    expectedBaseRef: "refs/remotes/origin/main",
  },
  {
    fetch: "+refs/heads/main:refs/remotes/origin/custom/default",
    branch: "main",
    ref: "refs/remotes/origin/custom/default",
    expectedBaseRef: undefined,
  },
])(
  "default remote branches use the local tracking name after fetching $fetch",
  async ({
    fetch,
    branch,
    ref,
    expectedBaseRef,
  }: {
    fetch: string;
    branch: string;
    ref: string;
    expectedBaseRef: string | undefined;
  }): Promise<void> => {
    const checkout = await setup();
    const { cli, repo } = checkout;

    await cli("commit", "--allow-empty", "-m", "base");

    await createBareRemoteAndFetch({
      checkout,
      remoteName: "origin",
      remoteBranches: [branch],
      fetchRefspec: fetch,
    });

    const comparison = await compare({ repo, signal: signal() });

    expect(comparison.baseRef).toBe(expectedBaseRef);

    expect(comparison.bases).toContainEqual({
      ref,
      name: ref.slice("refs/remotes/".length),
    });

    expect((await compare({ repo, base: { ref }, signal: signal() })).baseRef).toBe(ref);
  },
);

test("unconfigured remote refs stay selectable without creating an automatic default", async (): Promise<void> => {
  const { cli, repo } = await setup();

  await cli("commit", "--allow-empty", "-m", "base");
  await cli("update-ref", "refs/remotes/unconfigured/main", "HEAD");
  const comparison = await compare({ repo, signal: signal() });

  expect(comparison.defaultBaseRef).toBeUndefined();

  expect(comparison.bases).toEqual([
    { ref: "refs/heads/main", name: "main" },
    { ref: "refs/remotes/unconfigured/main", name: "unconfigured/main" },
  ]);

  expect(
    (
      await compare({
        repo,
        base: { ref: "refs/remotes/unconfigured/main" },
        signal: signal(),
      })
    ).baseRef,
  ).toBe("refs/remotes/unconfigured/main");
});

test("current main is selectable but not a default, remote HEAD aliases are omitted", async (): Promise<void> => {
  const { cli, repo } = await setup();

  await cli("commit", "--allow-empty", "-m", "base");
  await cli("branch", "topic");

  expect(await compare({ repo, signal: signal() })).toEqual({
    headOid: (await cli("rev-parse", "HEAD")).stdout.trim(),
    bases: [
      { ref: "refs/heads/main", name: "main" },
      { ref: "refs/heads/topic", name: "topic" },
    ],
    basesTruncated: false,
  });

  await cli("switch", "--detach");
  const detached = await compare({ repo, signal: signal() });

  expect(detached.baseRef).toBe("refs/heads/main");

  expect(detached.bases).toEqual([
    { ref: "refs/heads/main", name: "main" },
    { ref: "refs/heads/topic", name: "topic" },
  ]);

  await cli("switch", "main");
  await cli("update-ref", "refs/remotes/origin/trunk", "HEAD");
  await cli("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  const result = await compare({ repo, signal: signal() });

  expect(result.bases.map((base) => base.ref)).toEqual([
    "refs/heads/main",
    "refs/heads/topic",
    "refs/remotes/origin/trunk",
  ]);

  expect(result.baseRef).toBe("refs/remotes/origin/trunk");
});

test("unrelated histories and unborn HEAD return no merge base without a fabricated diff", async (): Promise<void> => {
  const { cli, repo } = await setup();

  await cli("commit", "--allow-empty", "-m", "main");
  await cli("switch", "--orphan", "independent");

  expect(await compare({ repo, signal: signal(), base: { ref: "refs/heads/main" } })).toMatchObject(
    {
      baseRef: "refs/heads/main",
    },
  );

  await cli("commit", "--allow-empty", "-m", "independent");
  const result = await compare({ repo, signal: signal(), base: { ref: "refs/heads/main" } });

  expect(result.mergeBaseOid).toBeUndefined();

  expect(result.baseOid).toBe((await cli("rev-parse", "main")).stdout.trim());
});

test("comparison preserves a regular file changed into a symbolic link", async (): Promise<void> => {
  const { root, cli, repo } = await setup();

  await writeFile(join(root, "type.txt"), "original file\n");
  await writeFile(join(root, "target.txt"), "target contents\n");
  await cli("add", ".");
  await cli("commit", "-m", "regular file base");
  await cli("switch", "-c", "feature");
  await rm(join(root, "type.txt"));
  await symlink("target.txt", join(root, "type.txt"), "file");

  const comparison = await compare({ repo, signal: signal() });

  const source = fromMergeBase(comparison);
  const { files } = await readDiffFiles(repo, source, { offset: 0 }, signal());

  expect(files).toMatchObject([{ path: "type.txt", status: "T" }]);
  const diff = await readDiff(repo, source, { path: "type.txt", status: "T" }, signal());

  expect(diff.summary).toMatchObject({
    path: "type.txt",
    status: "T",
    oldMode: "100644",
    newMode: "120000",
  });

  expect(diff.patch).toBe(
    (await cli("diff", "--full-index", "--find-renames", "main", "--", "type.txt")).stdout,
  );

  expect(diff.patch).toContain("-original file");
  expect(diff.patch).toContain("+target.txt");
});

const defaultRemoteRef: string = "refs/remotes/origin/trunk";
const selectedRemoteRef: string = "refs/remotes/origin/selected";
const reservedRefs: readonly string[] = [defaultRemoteRef, selectedRemoteRef];

interface RemoteBranchSet {
  branchPrefix: string;
  branchCount: number;
}

async function setupRemoteComparison({
  branchPrefix,
  branchCount,
}: RemoteBranchSet): Promise<ComparisonFixture> {
  const checkout: ComparisonFixture = await setup();
  const { root, cli }: ComparisonFixture = checkout;

  await writeFile(join(root, "file.txt"), "original\n");
  await cli("add", ".");
  await cli("commit", "-m", "shared base");
  await writeFile(join(root, "file.txt"), "changed\n");

  const remoteRefs: string[] = [...reservedRefs];

  for (let index: number = 0; index < branchCount; index++) {
    remoteRefs.push(`refs/remotes/origin/build/${branchPrefix}${index}`);
  }

  const updates: string[] = remoteRefs.map((ref: string): string => `create ${ref} HEAD\n`);
  const update: ReturnType<ComparisonFixture["cli"]> = cli("update-ref", "--stdin");

  if (!update.child.stdin) {
    throw new Error("Cannot write Git reference updates");
  }

  update.child.stdin.end(updates.join(""));
  await update;
  await cli("symbolic-ref", "refs/remotes/origin/HEAD", defaultRemoteRef);

  return checkout;
}

test("comparison keeps the default and selected bases beyond a full menu", async (): Promise<void> => {
  const { repo }: ComparisonFixture = await setupRemoteComparison({
    branchPrefix: "",
    branchCount: agentLimits.listPageEntries,
  });

  const automatic: GitComparison = await compare({ repo, signal: signal() });

  expect(automatic.bases.length).toBe(agentLimits.listPageEntries);
  expect(automatic.basesTruncated).toBe(true);
  expect(automatic.bases).toContainEqual({ ref: defaultRemoteRef, name: "origin/trunk" });
  expect(automatic.bases).not.toContainEqual({ ref: selectedRemoteRef, name: "origin/selected" });
  expect(automatic.baseRef).toBe(defaultRemoteRef);
  const { files } = await readDiffFiles(repo, fromMergeBase(automatic), { offset: 0 }, signal());

  expect(files).toMatchObject([{ path: "file.txt", status: "M" }]);

  const selected: GitComparison = await compare({
    repo,
    base: { ref: selectedRemoteRef },
    signal: signal(),
  });

  expect(selected.basesTruncated).toBe(true);
  expect(selected.bases).toHaveLength(agentLimits.listPageEntries);
  expect(selected.bases).toContainEqual({ ref: defaultRemoteRef, name: "origin/trunk" });
  expect(selected.bases).toContainEqual({ ref: selectedRemoteRef, name: "origin/selected" });
  expect(selected.baseRef).toBe(selectedRemoteRef);
  expect(selected.defaultBaseRef).toBe(defaultRemoteRef);

  expect(
    (await readDiffFiles(repo, fromMergeBase(selected), { offset: 0 }, signal())).files,
  ).toEqual(files);
});

// Each JSON entry contains the branch name twice. Keep the individual paths short enough for macOS.
const branchFolder: string = "integration-review/";
const branchesInFullMenu: number = agentLimits.listPageEntries - reservedRefs.length;
const bytesPerName: number = Math.ceil(agentLimits.resultBytes / branchesInFullMenu / 2);

const branchPrefix: string = branchFolder.repeat(
  Math.ceil(bytesPerName / Buffer.byteLength(branchFolder)),
);

const oversizedOutput: RemoteBranchSet = {
  branchPrefix,
  branchCount: Math.ceil(agentLimits.resultBytes / Buffer.byteLength(branchPrefix)),
};

test("the last configured remote can supply a default beyond the result limit", async (): Promise<void> => {
  const { root, cli, repo }: ComparisonFixture = await setup();
  const upstream: string = "refs/remotes/upstream/main";
  const config: string = join(root, ".git", "archived-remotes");

  const archived: string[] = [];

  for (let index: number = 0; index < oversizedOutput.branchCount; index++) {
    archived.push(`[remote "${branchPrefix}${index}"]\n  url = .\n`);
  }

  await cli("commit", "--allow-empty", "-m", "shared base");
  await cli("remote", "add", "upstream", ".");
  await cli("update-ref", upstream, "HEAD");
  await writeFile(config, archived.join(""));
  await cli("config", "include.path", config);

  const result: GitComparison = await compare({ repo, signal: signal() });

  expect(result.defaultBaseRef).toBe(upstream);
  expect(result.basesTruncated).toBe(false);
});

test.each([
  { overflow: "serialized menu", branchPrefix, branchCount: branchesInFullMenu },
  { overflow: "Git reference output", ...oversizedOutput },
])(
  "comparison still returns files when the $overflow exceeds the result limit",
  async (branches: RemoteBranchSet): Promise<void> => {
    const { repo }: ComparisonFixture = await setupRemoteComparison(branches);

    const result: GitComparison = await compare({
      repo,
      base: { ref: selectedRemoteRef },
      signal: signal(),
    });

    expect(result.basesTruncated).toBe(true);
    expect(result.bases).toContainEqual({ ref: defaultRemoteRef, name: "origin/trunk" });
    expect(result.bases).toContainEqual({ ref: selectedRemoteRef, name: "origin/selected" });

    expect(Buffer.byteLength(JSON.stringify(result.bases))).toBeLessThanOrEqual(
      agentLimits.resultBytes / 2,
    );

    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(agentLimits.resultBytes);
    const { files } = await readDiffFiles(repo, fromMergeBase(result), { offset: 0 }, signal());

    expect(files).toMatchObject([{ path: "file.txt", status: "M" }]);
  },
);

test("tracked comparison diff works when Git reference output exceeds the result limit", async (): Promise<void> => {
  const { root, repo, cli }: ComparisonFixture = await setupRemoteComparison(oversizedOutput);

  await cli("commit", "-am", "advance the selected branch");
  await cli("update-ref", selectedRemoteRef, "HEAD");
  await writeFile(join(root, "file.txt"), "latest\n");
  const selection = await compare({ repo, base: { ref: selectedRemoteRef }, signal: signal() });

  const diff: GitDiff = await readDiff(
    repo,
    fromMergeBase(selection),
    { path: "file.txt", status: "M" },
    signal(),
  );

  expect(diff.patch).toBe(
    (await cli("diff", "--full-index", selectedRemoteRef, "--", "file.txt")).stdout,
  );
});

test("comparison pages reject changed lists and a new first page contains only the new observation", async (): Promise<void> => {
  const { root, cli, repo } = await setup();

  await cli("commit", "--allow-empty", "-m", "base");
  await cli("switch", "-c", "feature");

  const firstPageNames = Array.from(
    { length: agentLimits.listPageEntries },
    (_unused: unknown, index: number): string => `page-${String(index).padStart(4, "0")}.txt`,
  );

  const finalFileName = "trailing.txt";

  for (const name of [...firstPageNames, finalFileName]) {
    await writeFile(join(root, name), "new\n");
  }

  const source = fromMergeBase(await compare({ repo, signal: signal() }));
  const first = await readDiffFiles(repo, source, { offset: 0 }, signal());

  expect(first.files.map((file) => file.path)).toEqual(firstPageNames);
  expect(first.nextOffset).toBe(firstPageNames.length);

  const second = await readDiffFiles(
    repo,
    source,
    { offset: first.nextOffset!, expectedListToken: first.listToken },
    signal(),
  );

  expect(second.files.map((file) => file.path)).toEqual([finalFileName]);
  expect(second.nextOffset).toBeUndefined();
  await rm(join(root, firstPageNames[0]!));

  await expect(
    readDiffFiles(
      repo,
      source,
      { offset: first.nextOffset!, expectedListToken: first.listToken },
      signal(),
    ),
  ).rejects.toMatchObject({ code: "conflict" });

  const refreshed = await readDiffFiles(repo, source, { offset: 0 }, signal());

  expect(refreshed.files.map((file) => file.path)).toEqual([
    ...firstPageNames.slice(1),
    finalFileName,
  ]);

  expect(refreshed.listToken).not.toBe(first.listToken);
});

test("selecting another base recomputes the merge base and excludes changes already shared with it", async (): Promise<void> => {
  const { root, cli, repo } = await setup();

  await cli("commit", "--allow-empty", "-m", "base");
  await cli("switch", "-c", "feature");
  await writeFile(join(root, "output.txt"), "committed\n");
  await cli("add", ".");
  await cli("commit", "-m", "output");
  await cli("branch", "reviewed");

  const main: GitComparison = await compare({
    repo,
    signal: signal(),
    base: { ref: "refs/heads/main" },
  });

  const reviewed: GitComparison = await compare({
    repo,
    signal: signal(),
    base: { ref: "refs/heads/reviewed" },
  });

  const initial = await readDiffFiles(repo, fromMergeBase(main), { offset: 0 }, signal());
  const current = await readDiffFiles(repo, fromMergeBase(reviewed), { offset: 0 }, signal());

  expect(initial.files).toMatchObject([{ path: "output.txt", status: "A" }]);
  expect(current.files).toEqual([]);

  await writeFile(join(root, "output.txt"), "new working text\n");
  const changed = await readDiffFiles(repo, fromMergeBase(reviewed), { offset: 0 }, signal());

  expect(changed.files).toMatchObject([{ path: "output.txt", status: "M" }]);
});

test("untracked binary files and oversized text reuse normal diff metadata and limits", async (): Promise<void> => {
  const { root, cli, repo } = await setup();

  await cli("commit", "--allow-empty", "-m", "base");
  await cli("switch", "-c", "feature");
  await writeFile(join(root, "binary.bin"), Buffer.from([0, 1, 2]));

  const binary = await readDiff(
    repo,
    { side: "worktree" },
    { path: "binary.bin", status: "?" },
    signal(),
  );

  expect(binary.summary).toMatchObject({ status: "?", binary: true });
  await writeFile(join(root, "large.txt"), "large text\n".repeat(agentLimits.resultBytes));

  const large = await readDiff(
    repo,
    { side: "worktree" },
    { path: "large.txt", status: "?" },
    signal(),
  );

  expect(large.truncated).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThanOrEqual(agentLimits.resultBytes);
});

test.each([
  "--output=outside",
  "HEAD",
  "refs/heads/main~1",
  "refs/heads/m*",
  "refs/remotes/origin",
  "refs/remotes/origin/HEAD",
  "refs/tags/version",
])(
  "comparison rejects unavailable or nonliteral base %s",
  async (baseRef: string): Promise<void> => {
    const { cli, repo } = await setup();

    await cli("commit", "--allow-empty", "-m", "base");
    await cli("switch", "-c", "feature");

    await cli("tag", "version");
    await cli("update-ref", "refs/remotes/origin/main", "HEAD");
    await cli("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

    await expect(compare({ repo, signal: signal(), base: { ref: baseRef } })).rejects.toMatchObject(
      {
        code: "invalid_argument",
      },
    );

    await expect(compare({ repo, tip: { ref: baseRef }, signal: signal() })).rejects.toMatchObject({
      code: "invalid_argument",
    });
  },
);

// A loose tag with a raw non-UTF-8 filename needs a byte-oriented filesystem.
test.skipIf(process.platform !== "linux")(
  "comparison rejects a tag prefix even when a matching tag is not UTF-8",
  async (): Promise<void> => {
    const { cli, repo }: ComparisonFixture = await setup();
    const baseRef: string = "refs/tags";

    await cli("commit", "--allow-empty", "-m", "base");
    const update: ReturnType<ComparisonFixture["cli"]> = cli("update-ref", "--stdin");

    assert(update.child.stdin);
    update.child.stdin.end(Buffer.from("create refs/tags/café HEAD\n", "latin1"));
    await update;

    await expect(compare({ repo, signal: signal(), base: { ref: baseRef } })).rejects.toMatchObject(
      {
        code: "invalid_argument",
      },
    );

    await expect(compare({ repo, tip: { ref: baseRef }, signal: signal() })).rejects.toMatchObject({
      code: "invalid_argument",
    });
  },
);

test("comparison respects cancellation before starting Git", async (): Promise<void> => {
  const { repo } = await setup();
  const controller = new AbortController();

  controller.abort(new AppError("cancelled", "Comparison cancelled"));

  await expect(compare({ repo, signal: controller.signal })).rejects.toMatchObject({
    code: "cancelled",
  });
});

test("a cached deletion and its untracked replacement keep separate list entries and diffs", async (): Promise<void> => {
  const { root, cli, repo } = await setup();

  await writeFile(join(root, "file.txt"), "original\n");
  await cli("add", ".");
  await cli("commit", "-m", "base");
  await cli("switch", "-c", "feature");
  await cli("rm", "--cached", "file.txt");
  await writeFile(join(root, "file.txt"), "replacement\n");
  const result = await compare({ repo, signal: signal() });

  const source: GitDiffSource = fromMergeBase(result);
  const { files } = await readDiffFiles(repo, source, { offset: 0 }, signal());

  expect(files).toMatchObject([
    { path: "file.txt", status: "D" },
    { path: "file.txt", status: "?" },
  ]);

  const deleted = await readDiff(repo, source, { path: "file.txt", status: "D" }, signal());
  const replacement = await readDiff(repo, source, { path: "file.txt", status: "?" }, signal());

  expect(deleted.summary.status).toBe("D");
  expect(deleted.patch).toContain("-original");
  expect(deleted.patch).not.toContain("+replacement");
  expect(replacement.summary.status).toBe("?");
  expect(replacement.patch).toContain("+replacement");
  expect(replacement.patch).not.toContain("-original");
});
