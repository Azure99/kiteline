import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import type { Repo, Workspace, WorkspaceEvent } from "@kiteline/shared/protocol";
import type {
  ReadinessOptions,
  WatchBudgetInput,
  WatchBudgetObservation,
  WatchSample,
} from "./support/watch-budget-child.ts";

const readiness: ReadinessOptions = { timeoutMs: 5000, intervalMs: 10 };

async function createScenarioDirectory(): Promise<string> {
  const root: string = await mkdtemp(join(tmpdir(), "kiteline-watch-budget-"));

  onTestFinished((): Promise<void> => rm(root, { recursive: true, force: true }));

  return root;
}

function workspace(id: string, path: string): Workspace {
  return { id, name: id, path };
}

function repository(id: string, rootPath: string, metadata: string): Repo {
  return {
    id,
    path: "",
    rootPath,
    gitDir: metadata,
    commonDir: metadata,
    linked: false,
    available: true,
  };
}

function directoryPaths(parent: string, prefix: string, count: number): string[] {
  const paths: string[] = [];

  for (let index: number = 0; index < count; index++) {
    paths.push(join(parent, `${prefix}-${index}`));
  }

  return paths;
}

async function runScenario<Input extends WatchBudgetInput>(
  input: Input,
): Promise<Extract<WatchBudgetObservation, { scenario: Input["scenario"] }>> {
  const result: { stdout: string; stderr: string } = await promisify(execFile)(
    process.execPath,
    [
      fileURLToPath(new URL("./support/watch-budget-child.ts", import.meta.url)),
      JSON.stringify(input),
    ],
    { timeout: 15_000 },
  );

  const observed: Extract<WatchBudgetObservation, { scenario: Input["scenario"] }> = JSON.parse(
    result.stdout,
  );

  return observed;
}

function statusEvents(
  observed: WatchSample,
  workspaceId: string,
  status: "normal" | "degraded",
): WorkspaceEvent[] {
  return observed.events.filter(
    (event: WorkspaceEvent): boolean =>
      event.type === "watch.status" && event.workspaceId === workspaceId && event.status === status,
  );
}

// Native inotify accounting is Linux-only; each child starts with an empty process-wide budget.
test.skipIf(process.platform !== "linux")(
  "exhausting one workspace preserves another owner's shared metadata watch",
  async (): Promise<void> => {
    const root: string = await createScenarioDirectory();
    const normal: Workspace = workspace("normal", join(root, "normal"));
    const limited: Workspace = workspace("limited", join(root, "limited"));
    const metadata: string = join(root, "metadata");
    const nativeWatchLimit: number = 12;

    const observed: Extract<WatchBudgetObservation, { scenario: "owners" }> = await runScenario({
      scenario: "owners",
      nativeWatchLimit,
      readiness,
      initialDirectories: [normal.path, limited.path, join(metadata, "refs", "heads")],
      workspaces: [normal, limited],
      repositories: [
        { workspaceId: normal.id, repository: repository("repo-normal", normal.path, metadata) },
        { workspaceId: limited.id, repository: repository("repo-limited", limited.path, metadata) },
      ],
      addedDirectories: directoryPaths(limited.path, "directory", 20),
      degradedWorkspaceIds: [limited.id],
      completedRepositories: { workspaceId: limited.id, repositoryIds: ["repo-limited"] },
      change: {
        workspaceId: normal.id,
        path: join(metadata, "HEAD"),
        contents: "ref: refs/heads/main\n",
      },
    });

    expect(statusEvents(observed.initial, normal.id, "normal")).not.toEqual([]);
    expect(statusEvents(observed.initial, limited.id, "normal")).not.toEqual([]);
    expect(statusEvents(observed.degraded, limited.id, "degraded")).not.toEqual([]);
    expect(statusEvents(observed.degraded, normal.id, "degraded")).toEqual([]);
    expect(observed.degraded.nativeWatches).toEqual(expect.any(Number));
    expect(observed.degraded.nativeWatches).toBeLessThanOrEqual(nativeWatchLimit);
    expect(statusEvents(observed.reconciled, limited.id, "normal")).toEqual([]);

    expect(observed.reconciled.events).toContainEqual(
      expect.objectContaining({ type: "workspace.changed", workspaceId: normal.id }),
    );

    expect(statusEvents(observed.restored, limited.id, "normal")).not.toEqual([]);
    expect(observed.closed).toBe(0);
  },
  20_000,
);

test.skipIf(process.platform !== "linux")(
  "exhausting shared metadata releases both overlapping workspaces without resubscribing",
  async (): Promise<void> => {
    const root: string = await createScenarioDirectory();
    const parent: Workspace = workspace("parent", join(root, "project"));
    const child: Workspace = workspace("child", join(parent.path, "child"));
    const metadata: string = join(root, "metadata");

    const observed: Extract<WatchBudgetObservation, { scenario: "shared" }> = await runScenario({
      scenario: "shared",
      nativeWatchLimit: 8,
      readiness,
      initialDirectories: [child.path, join(metadata, "refs")],
      workspaces: [parent, child],
      repositories: [
        { workspaceId: parent.id, repository: repository(parent.id, parent.path, metadata) },
        { workspaceId: child.id, repository: repository(child.id, child.path, metadata) },
      ],
      addedDirectories: directoryPaths(join(metadata, "refs"), "branch", 12),
      degradedWorkspaceIds: [parent.id, child.id],
      completedRepositories: { workspaceId: parent.id, repositoryIds: [parent.id] },
      observationWindow: { durationMs: 100, intervalMs: 5 },
    });

    for (const owner of [parent, child]) {
      expect(statusEvents(observed.initial, owner.id, "normal")).not.toEqual([]);
      expect(statusEvents(observed.degraded, owner.id, "degraded")).not.toEqual([]);
    }

    expect(observed.degraded.nativeWatches).toBe(0);

    expect(
      observed.reconciled.events.filter(
        (event: WorkspaceEvent): boolean =>
          event.type === "watch.status" && event.status === "normal",
      ),
    ).toEqual([]);

    expect(observed.closed).toBe(0);
  },
  20_000,
);

test.skipIf(process.platform !== "linux")(
  "degraded metadata remains excluded from another workspace's directory tree",
  async (): Promise<void> => {
    const root: string = await createScenarioDirectory();
    const normal: Workspace = workspace("normal", join(root, "normal"));
    const limited: Workspace = workspace("limited", join(root, "limited"));
    const metadata: string = join(normal.path, "metadata");

    const observed: Extract<WatchBudgetObservation, { scenario: "metadata-boundary" }> =
      await runScenario({
        scenario: "metadata-boundary",
        nativeWatchLimit: 12,
        readiness,
        initialDirectories: [join(metadata, "objects", "aa"), join(metadata, "refs"), limited.path],
        workspaces: [normal, limited],
        repositories: [
          { workspaceId: limited.id, repository: repository("repo", limited.path, metadata) },
        ],
        addedDirectories: directoryPaths(limited.path, "directory", 20),
        degradedWorkspaceIds: [limited.id],
        completedRepositories: { workspaceId: limited.id, repositoryIds: ["repo"] },
        metadataDirectories: directoryPaths(join(metadata, "objects"), "object", 20),
        change: { workspaceId: normal.id, path: join(normal.path, "visible"), contents: "changed" },
      });

    expect(statusEvents(observed.initial, normal.id, "normal")).not.toEqual([]);
    expect(statusEvents(observed.initial, limited.id, "normal")).not.toEqual([]);
    expect(statusEvents(observed.degraded, limited.id, "degraded")).not.toEqual([]);
    expect(statusEvents(observed.reconciled, normal.id, "degraded")).toEqual([]);
    expect(observed.reconciled.nativeWatches).toBe(observed.degraded.nativeWatches);

    expect(observed.reconciled.events).toContainEqual(
      expect.objectContaining({ type: "workspace.changed", workspaceId: normal.id }),
    );

    expect(observed.closed).toBe(0);
  },
  20_000,
);

test.skipIf(process.platform !== "linux")(
  "literal backslashes consume distinct watches and missing ancestors can exhaust the budget",
  async (): Promise<void> => {
    const root: string = await createScenarioDirectory();
    const project: string = join(root, "project");
    const literalDirectories: string[] = [];

    for (let slashCount: number = 1; slashCount <= 6; slashCount++) {
      literalDirectories.push(join(project, `a${"\\".repeat(slashCount)}b`));
    }

    const missing: Workspace = workspace("missing", join(root, "missing", "middle", "project"));
    const nativeWatchLimit: number = 4;

    const observed: Extract<WatchBudgetObservation, { scenario: "paths" }> = await runScenario({
      scenario: "paths",
      nativeWatchLimit,
      readiness,
      initialDirectories: [join(project, "a", "b"), ...literalDirectories],
      nativePaths: [project, root],
      workspace: missing,
      addedDirectories: [join(missing.path, "one", "two", "three")],
    });

    expect(observed.errors[0]).toEqual(expect.objectContaining({ code: "KITELINE_WATCH_LIMIT" }));
    expect(observed.watchesAtLimit).toEqual(expect.any(Number));
    expect(observed.watchesAtLimit).toBeLessThanOrEqual(nativeWatchLimit);
    expect(observed.watchesAfterClose).toBe(0);
    expect(statusEvents(observed.missingInitial, missing.id, "normal")).not.toEqual([]);
    expect(statusEvents(observed.missingDegraded, missing.id, "degraded")).not.toEqual([]);
    expect(observed.closed).toBe(0);
  },
  20_000,
);
