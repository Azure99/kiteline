import { afterEach, assert, expect, test, vi } from "vitest";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Repo, RepoDiscovery, WorkspaceEvent } from "@kiteline/shared/protocol";
import { WorkspaceWatches, watchIntervalMs } from "../src/watches.js";
import { Repositories } from "../src/git/repos.js";
import { MetadataStore } from "../src/metadata.js";
import { CursorBudget } from "../src/cursor-budget.js";
import { testConfig } from "./support/config.js";
import { gitRepoFixture, isolateGitEnvironment } from "./support/git.js";

const cleanups: (() => void | Promise<void>)[] = [];
const quietPeriodMs = watchIntervalMs * 2;
const poll = { timeout: 5_000 };

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function setup() {
  const home = await isolateGitEnvironment();

  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const root = join(home, "workspace");

  await mkdir(root);
  const metadata = new MetadataStore(testConfig(home), () => {});
  const workspace = await metadata.add(root);
  const events: WorkspaceEvent[] = [];
  const repos = new Repositories(metadata, new CursorBudget(), () => watches.syncSubscriptions());
  const watches = new WorkspaceWatches(metadata, repos, (event) => events.push(event));

  cleanups.push(
    () => repos.close(),
    () => watches.close(),
  );

  const expectChange = async (): Promise<void> => {
    await expect
      .poll(() => events, poll)
      .toContainEqual({
        type: "workspace.changed",
        workspaceId: workspace.id,
      });

    events.length = 0;
  };

  return {
    home,
    root: workspace.path,
    workspaceId: workspace.id,
    watches,
    events,
    metadata,
    repos,
    expectChange,
  };
}

test("an open file follows replacement and recreation while unselected files stay quiet", async () => {
  const { home, root, workspaceId, watches, events, expectChange } = await setup();
  const file = join(root, "price.ts");
  const replacement = join(home, "replacement");

  await writeFile(file, "50000");
  await writeFile(replacement, "90000");
  watches.set([{ workspaceId, path: "price.ts" }]);
  await writeFile(join(root, "unrelated"), "build output");
  await delay(quietPeriodMs);
  expect(events).toEqual([]);

  await rename(replacement, file);
  await expectChange();
  await rm(file);
  await expectChange();
  await writeFile(file, "71000");
  await expectChange();
}, 15_000);

test("changing directories drops the previous watch and reports only the current folder", async () => {
  const { root, workspaceId, watches, events, expectChange } = await setup();

  await mkdir(join(root, "src"));
  await mkdir(join(root, "docs"));
  watches.set([{ workspaceId, path: "src" }]);
  watches.set([{ workspaceId, path: "docs" }]);
  await writeFile(join(root, "src", "old.ts"), "no longer visible");
  await delay(quietPeriodMs);
  expect(events).toEqual([]);
  await writeFile(join(root, "docs", "guide.md"), "visible");
  await expectChange();

  watches.set([]);
  await writeFile(join(root, "docs", "notes.md"), "closed");
  await delay(quietPeriodMs);
  expect(events).toEqual([]);
}, 10_000);

test("a watch sent before discovery picks up the nested diff and a soft reset of its index base", async () => {
  const { home, root, workspaceId, watches, events, metadata, repos, expectChange } = await setup();
  const project = join(root, "project");
  const otherRoot = join(home, "other");

  await mkdir(project);
  await mkdir(otherRoot);
  const other = await metadata.add(otherRoot);
  const git = await gitRepoFixture(project);
  const file = join(project, "price.ts");

  await writeFile(file, "5000");
  await git("add", "price.ts");
  await git("commit", "-m", "base");
  await writeFile(file, "50000");
  await git("commit", "-am", "increase limit");

  const signal = new AbortController().signal;
  const repo = await repos.inspect(project, root, signal);
  const diff = { workspaceId, repoId: repo.id, path: "price.ts" };

  watches.set([diff, { ...diff, workspaceId: other.id }]);
  await repos.discover(workspaceId, undefined, signal);
  await writeFile(join(root, "price.ts"), "different file");
  await delay(quietPeriodMs);
  expect(events).toEqual([]);

  await writeFile(file, "90000");
  await expect.poll(() => events, poll).toEqual([{ type: "workspace.changed", workspaceId }]);

  events.length = 0;
  watches.set([{ workspaceId, repoId: repo.id }]);
  await git("reset", "--soft", "HEAD~");
  await expectChange();
}, 15_000);

async function discoverAll(repos: Repositories, workspaceId: string): Promise<Repo[]> {
  const signal: AbortSignal = new AbortController().signal;
  let page: RepoDiscovery = await repos.discover(workspaceId, undefined, signal);
  const found: Repo[] = [...page.repos];

  while (page.scanCursor) {
    page = await repos.discover(workspaceId, page.scanCursor, signal);
    found.push(...page.repos);
  }

  expect(page.complete).toBe(true);

  return found;
}

test("a linked worktree follows only the current branch across a switch without reflogs", async () => {
  const { root, workspaceId, watches, events, repos, expectChange } = await setup();
  const project = join(root, "project");
  const linked = join(root, "linked");

  await mkdir(project);
  const git = await gitRepoFixture(project);

  await git("config", "core.logAllRefUpdates", "false");
  await git("commit", "--allow-empty", "-m", "base");
  await writeFile(join(project, "rate"), "increased");
  await git("add", "rate");
  await git("commit", "-m", "change");
  await git("worktree", "add", "-b", "review", linked);

  const found: Repo[] = await discoverAll(repos, workspaceId);
  const repo: Repo | undefined = found.find((candidate) => candidate.path === "linked");

  assert(repo?.available);
  watches.set([{ workspaceId, repoId: repo.id }]);
  await delay(quietPeriodMs);
  events.length = 0;
  await git("-C", linked, "reset", "--soft", "HEAD~");
  await expectChange();
  await git("-C", linked, "switch", "-c", "feature/active");
  await expectChange();
  await delay(quietPeriodMs);
  events.length = 0;
  await git("branch", "-f", "review", "main");
  await delay(quietPeriodMs);
  expect(events).toEqual([]);
  await git("-C", linked, "reset", "--soft", "main");
  await expectChange();
}, 15_000);

// A cold Git for Windows can spend most of the test budget on submodule add alone.
const submoduleTestTimeoutMs: number = process.platform === "win32" ? 30_000 : 15_000;

test(
  "an open gitlink diff reports a commit in the discovered submodule",
  async () => {
    const { root, workspaceId, watches, events, repos, expectChange } = await setup();
    const git = await gitRepoFixture(root);
    const path = "library";
    const library = join(root, path);
    const rate = join(library, "rate.txt");

    await mkdir(library);
    const childGit = await gitRepoFixture(library);

    await writeFile(rate, "50000");
    await childGit("add", "rate.txt");
    await childGit("commit", "-m", "original rate");
    await git("submodule", "add", "./library", path);
    await git("submodule", "absorbgitdirs");
    await git("commit", "-m", "pin library");

    const found: Repo[] = await discoverAll(repos, workspaceId);
    const parent: Repo | undefined = found.find((repo) => repo.path === ".");

    assert(parent?.available);
    expect(found).toContainEqual(expect.objectContaining({ path, available: true }));
    watches.set([{ workspaceId, repoId: parent.id, path }]);
    await delay(quietPeriodMs);
    expect(events).toEqual([]);

    await writeFile(rate, "90000");
    await childGit("commit", "-am", "change rate");
    await expectChange();
  },
  submoduleTestTimeoutMs,
);
