import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AppError, type GitComparisonFile, type Repo } from "@kiteline/shared/protocol";
import { compare, compareDiff } from "../src/git/compare.js";
import { workingDiff } from "../src/git/diff.js";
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

function nameStatusRecords(files: GitComparisonFile[]): string {
  return files
    .map((file: GitComparisonFile): string => {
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

  const result = await compare({ repo, offset: 0, signal: signal() });

  expect(result).toMatchObject({
    defaultBaseRef: "refs/heads/main",
    baseRef: "refs/heads/main",
    mergeBaseOid,
  });

  expect(result.bases).toEqual([{ ref: "refs/heads/main", name: "main" }]);
  const tracked = (await cli("diff", "--name-status", "-M", "-z", mergeBaseOid)).stdout;
  const untracked = (await cli("ls-files", "--others", "--exclude-standard", "-z")).stdout;

  expect(nameStatusRecords(result.files.filter((file) => file.status !== "?"))).toBe(
    tracked.replace(/(^|\0)R\d+(?=\0)/g, "$1R"),
  );

  expect(
    result.files
      .filter((file) => file.status === "?")
      .map((file) => file.path + "\0")
      .join(""),
  ).toBe(untracked);

  expect(result.files).not.toContainEqual(expect.objectContaining({ path: "main-only.txt" }));
  for (const expected of [
    { path: "committed.txt", patchText: "+committed output" },
    { path: "staged.txt", patchText: "+staged output" },
    { path: "unstaged.txt", patchText: "+working output" },
    { path: "gone.txt", patchText: "-gone.txt original" },
  ]) {
    const diff = await compareDiff(repo, "refs/heads/main", expected.path, signal());

    expect(diff.patch).toContain(expected.patchText);
  }

  expect((await workingDiff(repo, "untracked.txt", "worktree", signal())).patch).toContain(
    "+new output",
  );

  expect(
    (await compareDiff(repo, "refs/heads/main", "renamed 中文.txt", signal())).summary,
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

  expect((await compare({ repo, offset: 0, signal: signal() })).baseRef).toBe(
    "refs/remotes/origin/trunk",
  );

  await cli("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");

  expect((await compare({ repo, offset: 0, signal: signal() })).baseRef).toBe(
    "refs/remotes/origin/main",
  );

  await cli("update-ref", "-d", "refs/remotes/origin/main");

  expect((await compare({ repo, offset: 0, signal: signal() })).baseRef).toBe(
    "refs/remotes/origin/master",
  );

  await cli("update-ref", "-d", "refs/remotes/origin/master");

  expect((await compare({ repo, offset: 0, signal: signal() })).baseRef).toBe(
    "refs/remotes/fork/trunk",
  );

  await cli("symbolic-ref", "--delete", "refs/remotes/fork/HEAD");

  expect((await compare({ repo, offset: 0, signal: signal() })).baseRef).toBe(
    "refs/remotes/z-upstream/trunk",
  );

  await cli("symbolic-ref", "--delete", "refs/remotes/z-upstream/HEAD");

  expect((await compare({ repo, offset: 0, signal: signal() })).baseRef).toBe(
    "refs/remotes/fork/main",
  );

  await cli("update-ref", "-d", "refs/remotes/fork/main");

  expect((await compare({ repo, offset: 0, signal: signal() })).baseRef).toBe(
    "refs/remotes/z-upstream/main",
  );

  await cli("update-ref", "-d", "refs/remotes/z-upstream/main");

  expect((await compare({ repo, offset: 0, signal: signal() })).baseRef).toBe(
    "refs/remotes/fork/master",
  );

  await cli("update-ref", "-d", "refs/remotes/fork/master");

  expect((await compare({ repo, offset: 0, signal: signal() })).baseRef).toBe(
    "refs/remotes/z-upstream/master",
  );

  await cli("update-ref", "-d", "refs/remotes/z-upstream/master");
  expect((await compare({ repo, offset: 0, signal: signal() })).baseRef).toBe("refs/heads/main");
  await cli("branch", "-d", "main");
  expect((await compare({ repo, offset: 0, signal: signal() })).baseRef).toBe("refs/heads/master");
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

  const comparison = await compare({ repo, offset: 0, signal: signal() });

  expect(comparison.baseRef).toBeUndefined();
  expect(comparison.defaultBaseRef).toBeUndefined();

  expect(comparison.bases).toEqual([
    { ref: "refs/remotes/origin/topic/main", name: "origin/topic/main" },
  ]);

  expect(
    (
      await compare({
        repo,
        offset: 0,
        baseRef: "refs/remotes/origin/topic/main",
        signal: signal(),
      })
    ).baseRef,
  ).toBe("refs/remotes/origin/topic/main");
});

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

    expect((await compare({ repo, offset: 0, signal: signal() })).baseRef).toBe(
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

    const comparison = await compare({ repo, offset: 0, signal: signal() });

    expect(comparison.baseRef).toBe(expectedBaseRef);

    expect(comparison.bases).toContainEqual({
      ref,
      name: ref.slice("refs/remotes/".length),
    });

    expect((await compare({ repo, offset: 0, baseRef: ref, signal: signal() })).baseRef).toBe(ref);
  },
);

test("unconfigured remote refs stay selectable without creating an automatic default", async (): Promise<void> => {
  const { cli, repo } = await setup();

  await cli("commit", "--allow-empty", "-m", "base");
  await cli("update-ref", "refs/remotes/unconfigured/main", "HEAD");
  const comparison = await compare({ repo, offset: 0, signal: signal() });

  expect(comparison.defaultBaseRef).toBeUndefined();

  expect(comparison.bases).toEqual([
    { ref: "refs/remotes/unconfigured/main", name: "unconfigured/main" },
  ]);

  expect(
    (
      await compare({
        repo,
        offset: 0,
        baseRef: "refs/remotes/unconfigured/main",
        signal: signal(),
      })
    ).baseRef,
  ).toBe("refs/remotes/unconfigured/main");
});

test("current main is omitted, remote HEAD aliases are omitted, and no default remains explicit", async (): Promise<void> => {
  const { cli, repo } = await setup();

  await cli("commit", "--allow-empty", "-m", "base");
  await cli("branch", "topic");

  expect(await compare({ repo, offset: 0, signal: signal() })).toEqual({
    bases: [{ ref: "refs/heads/topic", name: "topic" }],
    files: [],
  });

  await cli("switch", "--detach");
  const detached = await compare({ repo, offset: 0, signal: signal() });

  expect(detached.baseRef).toBe("refs/heads/main");

  expect(detached.bases).toEqual([
    { ref: "refs/heads/main", name: "main" },
    { ref: "refs/heads/topic", name: "topic" },
  ]);

  await cli("switch", "main");
  await cli("update-ref", "refs/remotes/origin/trunk", "HEAD");
  await cli("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  const result = await compare({ repo, offset: 0, signal: signal() });

  expect(result.bases.map((base) => base.ref)).toEqual([
    "refs/heads/topic",
    "refs/remotes/origin/trunk",
  ]);

  expect(result.baseRef).toBe("refs/remotes/origin/trunk");
});

test("unrelated histories and unborn HEAD return no merge base without a fabricated diff", async (): Promise<void> => {
  const { cli, repo } = await setup();

  await cli("commit", "--allow-empty", "-m", "main");
  await cli("switch", "--orphan", "independent");

  expect(
    await compare({ repo, offset: 0, signal: signal(), baseRef: "refs/heads/main" }),
  ).toMatchObject({
    baseRef: "refs/heads/main",
    files: [],
  });

  await cli("commit", "--allow-empty", "-m", "independent");
  const result = await compare({ repo, offset: 0, signal: signal(), baseRef: "refs/heads/main" });

  expect(result.mergeBaseOid).toBeUndefined();

  await expect(compareDiff(repo, "refs/heads/main", "file.txt", signal())).rejects.toMatchObject({
    code: "conflict",
  });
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

  const comparison = await compare({ repo, offset: 0, signal: signal() });

  expect(comparison.files).toEqual([{ path: "type.txt", status: "T" }]);
  const diff = await compareDiff(repo, "refs/heads/main", "type.txt", signal());

  expect(diff.summary).toMatchObject({
    path: "type.txt",
    status: "T",
    oldMode: "100644",
    newMode: "120000",
  });

  expect(diff.patch).toBe((await cli("diff", "--find-renames", "main", "--", "type.txt")).stdout);
  expect(diff.patch).toContain("-original file");
  expect(diff.patch).toContain("+target.txt");
});

test("a branch menu over the size limit rejects the comparison list and tracked diff", async (): Promise<void> => {
  const { root, cli, repo } = await setup();

  await writeFile(join(root, "file.txt"), "original\n");
  await cli("add", ".");
  await cli("commit", "-m", "shared base");
  await cli("switch", "-c", "feature");
  await writeFile(join(root, "file.txt"), "changed\n");
  const oid = (await cli("rev-parse", "HEAD")).stdout.trim();

  // Long names overflow the JSON menu before the smaller for-each-ref output reaches its limit.
  const branchNamePrefix =
    "comparison-menu-budget/long-branch-name/long-branch-name/long-branch-name/";

  const entryBytes = Buffer.byteLength(
    JSON.stringify({ ref: `refs/heads/${branchNamePrefix}`, name: branchNamePrefix }),
  );

  const branchCount = Math.ceil(agentLimits.resultBytes / entryBytes);

  const packedRefs = Array.from(
    { length: branchCount },
    (_unused: unknown, index: number): string => `${oid} refs/heads/${branchNamePrefix}${index}\n`,
  );

  await writeFile(join(root, ".git", "packed-refs"), packedRefs.join(""));

  const failure = {
    code: "limit_exceeded",
    message: "Comparison branch list exceeds the size limit",
  };

  await expect(compare({ repo, offset: 0, signal: signal() })).rejects.toMatchObject(failure);

  await expect(compareDiff(repo, "refs/heads/main", "file.txt", signal())).rejects.toMatchObject(
    failure,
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

  const first = await compare({ repo, offset: 0, signal: signal() });

  expect(first.files.map((file) => file.path)).toEqual(firstPageNames);
  expect(first.nextOffset).toBe(firstPageNames.length);

  const second = await compare({
    repo,
    offset: first.nextOffset!,
    signal: signal(),
    expectedListToken: first.listToken,
  });

  expect(second.files.map((file) => file.path)).toEqual([finalFileName]);
  expect(second.nextOffset).toBeUndefined();
  await rm(join(root, firstPageNames[0]!));

  await expect(
    compare({
      repo,
      offset: first.nextOffset!,
      signal: signal(),
      expectedListToken: first.listToken,
    }),
  ).rejects.toMatchObject({ code: "conflict" });

  const refreshed = await compare({ repo, offset: 0, signal: signal() });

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

  expect(
    (await compare({ repo, offset: 0, signal: signal(), baseRef: "refs/heads/main" })).files,
  ).toEqual([{ path: "output.txt", status: "A" }]);

  expect(
    (await compare({ repo, offset: 0, signal: signal(), baseRef: "refs/heads/reviewed" })).files,
  ).toEqual([]);

  await writeFile(join(root, "output.txt"), "new working text\n");

  expect(
    (await compare({ repo, offset: 0, signal: signal(), baseRef: "refs/heads/reviewed" })).files,
  ).toEqual([{ path: "output.txt", status: "M" }]);
});

test("untracked binary files and oversized text reuse normal diff metadata and limits", async (): Promise<void> => {
  const { root, cli, repo } = await setup();

  await cli("commit", "--allow-empty", "-m", "base");
  await cli("switch", "-c", "feature");
  await writeFile(join(root, "binary.bin"), Buffer.from([0, 1, 2]));
  const binary = await workingDiff(repo, "binary.bin", "worktree", signal());

  expect(binary.summary).toMatchObject({ status: "?", binary: true });
  await writeFile(join(root, "large.txt"), "large text\n".repeat(agentLimits.resultBytes));
  const large = await workingDiff(repo, "large.txt", "worktree", signal());

  expect(large.truncated).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThanOrEqual(agentLimits.resultBytes);
});

test.each(["--output=outside", "HEAD", "refs/heads/main~1", "refs/heads/feature"])(
  "comparison rejects unavailable or nonliteral base %s",
  async (baseRef: string): Promise<void> => {
    const { cli, repo } = await setup();

    await cli("commit", "--allow-empty", "-m", "base");
    await cli("switch", "-c", "feature");

    await expect(
      compare({ repo, offset: 0, signal: signal(), baseRef: baseRef }),
    ).rejects.toMatchObject({
      code: "invalid_argument",
    });

    await expect(compareDiff(repo, baseRef, "file.txt", signal())).rejects.toMatchObject({
      code: "invalid_argument",
    });
  },
);

test("comparison respects cancellation before starting Git", async (): Promise<void> => {
  const { repo } = await setup();
  const controller = new AbortController();

  controller.abort(new AppError("cancelled", "Comparison cancelled"));

  await expect(compare({ repo, offset: 0, signal: controller.signal })).rejects.toMatchObject({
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
  const result = await compare({ repo, offset: 0, signal: signal() });

  expect(result.files).toEqual([
    { path: "file.txt", status: "D" },
    { path: "file.txt", status: "?" },
  ]);

  const deleted = await compareDiff(repo, "refs/heads/main", "file.txt", signal());
  const replacement = await workingDiff(repo, "file.txt", "worktree", signal());

  expect(deleted.summary.status).toBe("D");
  expect(deleted.patch).toContain("-original");
  expect(deleted.patch).not.toContain("+replacement");
  expect(replacement.summary.status).toBe("?");
  expect(replacement.patch).toContain("+replacement");
  expect(replacement.patch).not.toContain("-original");
});
