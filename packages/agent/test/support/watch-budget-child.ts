import { readdirSync, readFileSync, type Stats } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { setImmediate, setTimeout } from "node:timers/promises";
import { setNativeWatchLimit, watch } from "chokidar";
import type { Repo, Workspace, WorkspaceEvent } from "@kiteline/shared/protocol";
import { WatchRoots } from "../../dist/watch-roots.js";

export interface ReadinessOptions {
  timeoutMs: number;
  intervalMs: number;
}

interface ScenarioInput {
  nativeWatchLimit: number;
  initialDirectories: string[];
  addedDirectories: string[];
  readiness: ReadinessOptions;
}

interface WorkspaceInput extends ScenarioInput {
  workspaces: Workspace[];
  repositories: { workspaceId: string; repository: Repo }[];
  degradedWorkspaceIds: string[];
  completedRepositories: { workspaceId: string; repositoryIds: string[] };
}

interface FileChange {
  workspaceId: string;
  path: string;
  contents: string;
}

export type WatchBudgetInput =
  | (WorkspaceInput & { scenario: "owners"; change: FileChange })
  | (WorkspaceInput & {
      scenario: "shared";
      observationWindow: { durationMs: number; intervalMs: number };
    })
  | (WorkspaceInput & {
      scenario: "metadata-boundary";
      metadataDirectories: string[];
      change: FileChange;
    })
  | (ScenarioInput & { scenario: "paths"; nativePaths: string[]; workspace: Workspace });

export interface WatchSample {
  events: WorkspaceEvent[];
  nativeWatches: number;
}

interface WorkspaceSamples {
  initial: WatchSample;
  degraded: WatchSample;
  reconciled: WatchSample;
}

type WorkspaceObservation =
  | (WorkspaceSamples & { scenario: "owners"; restored: WatchSample })
  | (WorkspaceSamples & { scenario: "shared" })
  | (WorkspaceSamples & { scenario: "metadata-boundary" });

interface NativeWatchError {
  name: string;
  message: string;
  code?: string;
}

interface LiteralPathsObservation {
  scenario: "paths";
  errors: NativeWatchError[];
  watchesAtLimit: number;
  watchesAfterClose: number;
  missingInitial: WatchSample;
  missingDegraded: WatchSample;
}

export type WatchBudgetObservation = (WorkspaceObservation | LiteralPathsObservation) & {
  closed: number;
};

function readNativeWatchCount(): number {
  let total: number = 0;

  for (const fd of readdirSync("/proc/self/fdinfo")) {
    try {
      total += (readFileSync(`/proc/self/fdinfo/${fd}`, "utf8").match(/^inotify wd:/gm) ?? [])
        .length;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
  }

  return total;
}

async function waitForObservation(
  check: () => boolean,
  options: ReadinessOptions,
  events: WorkspaceEvent[],
): Promise<void> {
  const deadline: number = Date.now() + options.timeoutMs;

  while (!check()) {
    if (Date.now() >= deadline) {
      throw new Error(
        `Watch observation timed out: ${JSON.stringify({ events, nativeWatches: readNativeWatchCount() })}`,
      );
    }

    await setTimeout(options.intervalMs);
  }
}

function readWatchSample(events: WorkspaceEvent[]): WatchSample {
  return { events: [...events], nativeWatches: readNativeWatchCount() };
}

function hasStatus(
  events: WorkspaceEvent[],
  workspaceId: string,
  status: "normal" | "degraded",
): boolean {
  return events.some(
    (event: WorkspaceEvent): boolean =>
      event.type === "watch.status" && event.workspaceId === workspaceId && event.status === status,
  );
}

async function createDirectories(paths: string[]): Promise<void> {
  for (const path of paths) {
    await mkdir(path, { recursive: true });
  }
}

async function observeWorkspaceBudget(
  input: Exclude<WatchBudgetInput, { scenario: "paths" }>,
): Promise<WorkspaceObservation> {
  const events: WorkspaceEvent[] = [];

  const watches: WatchRoots = new WatchRoots((event: WorkspaceEvent): void => {
    events.push(event);
  });

  try {
    watches.set(input.workspaces);
    for (const registration of input.repositories) {
      watches.repo(registration.workspaceId, registration.repository);
    }

    await waitForObservation(
      (): boolean =>
        input.workspaces.every((workspace: Workspace): boolean =>
          hasStatus(events, workspace.id, "normal"),
        ),
      input.readiness,
      events,
    );

    const initial: WatchSample = readWatchSample(events);

    await createDirectories(input.addedDirectories);

    await waitForObservation(
      (): boolean =>
        input.degradedWorkspaceIds.every((id: string): boolean =>
          hasStatus(events, id, "degraded"),
        ),
      input.readiness,
      events,
    );

    if (input.scenario === "shared") {
      await waitForObservation(
        (): boolean => readNativeWatchCount() === 0,
        input.readiness,
        events,
      );
    } else {
      await setImmediate();
    }

    const degraded: WatchSample = readWatchSample(events);

    events.length = 0;
    if (input.scenario === "owners") {
      watches.set(input.workspaces);
    }

    watches.reposComplete(
      input.completedRepositories.workspaceId,
      new Set(input.completedRepositories.repositoryIds),
    );

    if (input.scenario === "shared") {
      const deadline: number = Date.now() + input.observationWindow.durationMs;

      while (Date.now() < deadline) {
        if (
          events.some(
            (event: WorkspaceEvent): boolean =>
              event.type === "watch.status" && event.status === "normal",
          )
        ) {
          break;
        }

        await setTimeout(input.observationWindow.intervalMs);
      }

      // Include status events delivered while closing in the observation, as in the original test.
      await watches.close();

      return { scenario: input.scenario, initial, degraded, reconciled: readWatchSample(events) };
    }

    if (input.scenario === "metadata-boundary") {
      await createDirectories(input.metadataDirectories);
    }

    await writeFile(input.change.path, input.change.contents);

    await waitForObservation(
      (): boolean =>
        events.some(
          (event: WorkspaceEvent): boolean =>
            event.type === "workspace.changed" && event.workspaceId === input.change.workspaceId,
        ),
      input.readiness,
      events,
    );

    const reconciled: WatchSample = readWatchSample(events);

    if (input.scenario === "metadata-boundary") {
      return { scenario: input.scenario, initial, degraded, reconciled };
    }

    const removedWorkspace: Workspace | undefined = input.workspaces.find(
      (workspace: Workspace): boolean => workspace.id === input.completedRepositories.workspaceId,
    );

    if (!removedWorkspace) {
      throw new Error("Workspace to restore is not registered");
    }

    watches.set(
      input.workspaces.filter(
        (workspace: Workspace): boolean => workspace.id !== removedWorkspace.id,
      ),
    );

    await rm(removedWorkspace.path, { recursive: true });
    await mkdir(removedWorkspace.path);
    events.length = 0;
    watches.set(input.workspaces);

    await waitForObservation(
      (): boolean => hasStatus(events, removedWorkspace.id, "normal"),
      input.readiness,
      events,
    );

    return {
      scenario: input.scenario,
      initial,
      degraded,
      reconciled,
      restored: readWatchSample(events),
    };
  } finally {
    await watches.close();
    await setImmediate();
  }
}

async function observeLiteralPaths(
  input: Extract<WatchBudgetInput, { scenario: "paths" }>,
): Promise<LiteralPathsObservation> {
  const errors: NativeWatchError[] = [];

  const watcher: ReturnType<typeof watch> = watch(input.nativePaths, {
    ignored: (_path: string, stats?: Stats): boolean => stats !== undefined && !stats.isDirectory(),
    ignoreInitial: true,
    followSymlinks: false,
    usePolling: false,
  });

  watcher.on("error", (error: unknown): void => {
    if (!(error instanceof Error)) {
      throw error;
    }

    const observed: NativeWatchError = { name: error.name, message: error.message };

    if ("code" in error && typeof error.code === "string") {
      observed.code = error.code;
    }

    errors.push(observed);
  });

  let watchesAtLimit: number;

  try {
    await waitForObservation((): boolean => errors.length > 0, input.readiness, []);
    watchesAtLimit = readNativeWatchCount();
  } finally {
    await watcher.close();
    await setImmediate();
  }

  const watchesAfterClose: number = readNativeWatchCount();
  const events: WorkspaceEvent[] = [];

  const watches: WatchRoots = new WatchRoots((event: WorkspaceEvent): void => {
    events.push(event);
  });

  try {
    watches.set([input.workspace]);

    await waitForObservation(
      (): boolean => hasStatus(events, input.workspace.id, "normal"),
      input.readiness,
      events,
    );

    const missingInitial: WatchSample = readWatchSample(events);

    await createDirectories(input.addedDirectories);

    await waitForObservation(
      (): boolean => hasStatus(events, input.workspace.id, "degraded"),
      input.readiness,
      events,
    );

    return {
      scenario: input.scenario,
      errors,
      watchesAtLimit,
      watchesAfterClose,
      missingInitial,
      missingDegraded: readWatchSample(events),
    };
  } finally {
    await watches.close();
    await setImmediate();
  }
}

async function main(): Promise<void> {
  const serializedInput: string | undefined = process.argv[2];

  if (serializedInput === undefined) {
    throw new Error("Watch-budget scenario input is required");
  }

  const input: WatchBudgetInput = JSON.parse(serializedInput);

  setNativeWatchLimit(input.nativeWatchLimit);
  await createDirectories(input.initialDirectories);

  const observed: WorkspaceObservation | LiteralPathsObservation =
    input.scenario === "paths"
      ? await observeLiteralPaths(input)
      : await observeWorkspaceBudget(input);

  console.log(JSON.stringify({ ...observed, closed: readNativeWatchCount() }));
}

await main();
