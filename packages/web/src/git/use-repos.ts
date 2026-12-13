import { useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { GitStatus, Repo, RepoDiscovery } from "@kiteline/shared/protocol";
import { ApiError } from "../lib/api";
import { cursorRpc, releaseCursor } from "../lib/cursors";
import { defaultRefreshInterval } from "../lib/workspace-refresh";
import { useRead, type ReadRegistration } from "../lib/use-read";
import {
  readController,
  type ReadController,
  type ReadHandle,
  type ReadIO,
  type ReadOptions,
} from "../lib/read-controller";
import { GitStatusState } from "./use-status";
import { browserConnection, type BrowserConnectionSnapshot } from "../lib/browser-connection";

export interface DiscoveryConnection {
  generation: number;
  deviceLastSeenAt: string | null;
  eventsStatus: BrowserConnectionSnapshot["status"];
  deviceOnline: boolean;
}

export interface WorkspaceDiscoveryMemory {
  discovery?: { connection: DiscoveryConnection; result: RepoDiscovery };
}

interface DiscoveryRetention {
  memory: WorkspaceDiscoveryMemory;
  connection(): DiscoveryConnection | undefined;
}

export function currentDiscoveryConnection(
  deviceId: string,
  connection: BrowserConnectionSnapshot,
): DiscoveryConnection {
  const device = connection.devices?.find((entry) => entry.id === deviceId);
  return {
    generation: connection.connectionGeneration ?? 0,
    deviceLastSeenAt: device?.lastSeenAt ?? null,
    eventsStatus: connection.status,
    deviceOnline: device?.status === "online",
  };
}

interface RepoDependency {
  repoId: string;
  updateEnabled(confirmed: boolean): void;
}

export interface RepoReadPrerequisite {
  found(repoId: string): boolean;
  register<T>(repoId: string, options: ReadOptions<T>): ReadHandle;
  update<T>(handle: ReadHandle, repoId: string, options: ReadOptions<T>): void;
  forget(handle: { dispose(): void }): void;
  status(repoId: string, resource: object): GitStatusState;
}

export interface WorkspaceGitView {
  repos: (Repo & { discovered: boolean })[];
  scan?: RepoDiscovery;
  busy: boolean;
  error?: unknown;
  discover(): Promise<void>;
  scanComplete: boolean;
  defaultRepoId?: string;
  read: RepoReadPrerequisite;
}

export class WorkspaceGitState implements RepoReadPrerequisite {
  private observed: Repo[] = [];
  private confirmed = new Map<string, Repo>();
  private scan?: RepoDiscovery;
  private cursor?: string;
  private cleanup: Promise<void> = Promise.resolve();
  private initialScan = true;
  private dependencies = new Map<{ dispose(): void }, RepoDependency>();
  private statuses = new Map<string, GitStatusState>();
  private listeners = new Set<() => void>();
  private version = 0;
  readonly discovery: ReadHandle;
  private stopDiscovery?: () => void;
  private gitVisible = false;
  private discoveryTimer?: ReturnType<typeof setInterval>;
  private discoveryEnabled = false;
  private selectedStatus?: GitStatusState;
  private statusPanels = { files: false, git: false };

  constructor(
    readonly deviceId: string,
    readonly workspaceId: string,
    private controller: ReadController = readController,
    private retention?: DiscoveryRetention,
  ) {
    this.discovery = controller.register(this.options({ enabled: false, visible: false }));
    this.subscribeDiscovery();
  }

  private subscribeDiscovery(): void {
    this.stopDiscovery ??= this.discovery.subscribe(() => {
      if (!this.discovery.snapshot().valid) this.confirmed.clear();
      this.synchronizeDependencies();
      this.notify();
    });
  }

  private synchronizeDependencies(): void {
    for (const dependency of this.dependencies.values()) {
      dependency.updateEnabled(this.found(dependency.repoId));
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  snapshot = (): number => this.version;
  private notify(): void {
    this.version++;
    for (const listener of this.listeners) listener();
  }
  found = (repoId: string): boolean =>
    this.discovery.snapshot().valid && this.confirmed.has(repoId);

  private options({
    enabled,
    visible,
    initialResult,
  }: {
    enabled: boolean;
    visible: boolean;
    initialResult?: RepoDiscovery;
  }): ReadOptions<RepoDiscovery | undefined> {
    return {
      enabled,
      visible,
      dependencies: [this.deviceId, this.workspaceId],
      freshness: "snapshot",
      initialResult: initialResult ? { value: initialResult } : undefined,
      read: async (io) => {
        await this.readDiscovery(io);
        return undefined;
      },
      receive: (result) => {
        if (!result) return;
        this.scan = result;
        this.observed = result.repos;
        this.confirmed = new Map(result.repos.map((repo) => [repo.id, repo]));
        this.initialScan = false;
      },
      cancelled: () => this.releaseDiscoveryCursor(),
      foreground: () => {
        if (this.gitVisible) this.discovery.invalidate();
      },
    };
  }

  private discoveryConnection(): DiscoveryConnection | undefined {
    const connection = this.retention?.connection();
    if (!connection?.deviceOnline) return undefined;
    if (connection.eventsStatus === "disconnected" && connection.generation > 0) return undefined;
    return connection;
  }

  private retainedDiscovery(): RepoDiscovery | undefined {
    const retained = this.retention?.memory.discovery;
    const connection = this.discoveryConnection();
    if (!retained || !connection) return undefined;
    if (retained.connection.generation !== connection.generation) return undefined;
    if (retained.connection.deviceLastSeenAt !== connection.deviceLastSeenAt) return undefined;
    return retained.result;
  }
  updateVisibility({
    online,
    files,
    git,
  }: {
    online: boolean;
    files: boolean;
    git: boolean;
  }): void {
    this.subscribeDiscovery();
    const openedGit = git && !this.gitVisible;
    this.gitVisible = git;
    if (this.discoveryEnabled !== online || openedGit || !git) {
      clearInterval(this.discoveryTimer);
      this.discoveryTimer = undefined;
      if (online && git)
        this.discoveryTimer = setInterval(this.discovery.invalidate, defaultRefreshInterval);
    }
    this.discoveryEnabled = online;
    const initialResult = !git ? this.retainedDiscovery() : undefined;
    this.discovery.update(this.options({ enabled: online, visible: files || git, initialResult }));
    if (online && openedGit && !this.discovery.snapshot().busy) this.discovery.invalidate();
  }
  updateSelectedStatus({
    repoId,
    resource,
    active,
    panels,
  }: {
    repoId?: string;
    resource?: object;
    active: boolean;
    panels: { files: boolean; git: boolean };
  }): void {
    const openedPanel =
      (panels.files && !this.statusPanels.files) || (panels.git && !this.statusPanels.git);
    this.statusPanels = panels;
    const state = repoId && resource ? this.status(repoId, resource) : undefined;
    const changedRepository = this.selectedStatus !== state;
    if (changedRepository) this.selectedStatus?.updateEnabled({ enabled: false });
    this.selectedStatus = state;
    state?.updateEnabled({ enabled: active });
    if (openedPanel && !changedRepository) state?.refreshForPanelOpen();
  }
  private releaseDiscoveryCursor(): void {
    const cursor = this.cursor;
    this.cursor = undefined;
    if (!cursor) return;
    this.cleanup = releaseCursor(this.deviceId, "repo", cursor);
  }
  private async readDiscovery(io: ReadIO): Promise<void> {
    const connection = this.discoveryConnection();
    if (io.recovered || !this.discovery.snapshot().valid) this.initialScan = true;
    else await this.cleanup;
    while (!io.signal.aborted) {
      const cursor = this.cursor;
      let found: RepoDiscovery;
      try {
        found = await cursorRpc(
          this.deviceId,
          "repos.discover",
          { workspaceId: this.workspaceId, scanCursor: cursor },
          io.signal,
        );
      } catch (error) {
        if (io.signal.aborted) throw error;
        this.releaseDiscoveryCursor();
        if (cursor && error instanceof ApiError && error.code === "conflict") continue;
        throw error;
      }
      const previousScan = cursor ? this.scan : undefined;
      const accumulated = new Map((previousScan?.repos ?? []).map((repo) => [repo.id, repo]));
      for (const repo of found.repos) accumulated.set(repo.id, repo);
      const accepted = io.commit(() => {
        this.cursor = found.scanCursor;
        this.scan = {
          ...found,
          repos: [...accumulated.values()],
          issues: [...(previousScan?.issues ?? []), ...found.issues],
        };
        if (found.complete) this.confirmed.clear();
        for (const repo of found.complete ? accumulated.values() : found.repos)
          this.confirmed.set(repo.id, repo);
        const observed = new Map(
          (found.complete ? [] : this.observed).map((repo) => [repo.id, repo]),
        );
        for (const repo of this.confirmed.values()) observed.set(repo.id, repo);
        this.observed = [...observed.values()].sort((left, right) =>
          left.path.localeCompare(right.path),
        );
        if (found.complete) {
          this.initialScan = false;
          if (connection && this.retention)
            this.retention.memory.discovery = {
              connection,
              result: {
                repos: this.observed,
                issues: this.scan.issues,
                complete: true,
              },
            };
        }
      });
      if (!accepted) {
        await releaseCursor(this.deviceId, "repo", found.scanCursor);
        return;
      }
      this.synchronizeDependencies();
      this.notify();
      if (!found.scanCursor) return;
      if (!this.initialScan && accumulated.size >= this.observed.length) return;
    }
  }
  register<T>(repoId: string, options: ReadOptions<T>): ReadHandle {
    const handle = this.controller.register({
      ...options,
      enabled: options.enabled && this.found(repoId),
    });
    if (options.enabled) this.rememberDependency(handle, repoId, options);
    return handle;
  }
  private rememberDependency<T>(handle: ReadHandle, repoId: string, options: ReadOptions<T>): void {
    this.dependencies.set(handle, {
      repoId,
      updateEnabled: (confirmed) =>
        handle.update({ ...options, enabled: options.enabled && confirmed }),
    });
  }
  update<T>(handle: ReadHandle, repoId: string, options: ReadOptions<T>): void {
    this.rememberDependency(handle, repoId, options);
    handle.update({ ...options, enabled: options.enabled && this.found(repoId) });
  }
  forget(handle: { dispose(): void }): void {
    this.dependencies.delete(handle);
    handle.dispose();
  }
  status(repoId: string, resource: object): GitStatusState {
    let state = this.statuses.get(repoId);
    if (!state) {
      state = new GitStatusState(this.deviceId, this.workspaceId, repoId, resource, this);
      this.statuses.set(repoId, state);
    }
    return state;
  }
  view(): WorkspaceGitView {
    const state = this.discovery.snapshot();
    const repos = this.observed.map((repo) => ({ ...repo, discovered: this.found(repo.id) }));
    return {
      repos,
      scan: this.scan,
      busy: state.busy,
      error: state.error,
      discover: this.discovery.refresh,
      scanComplete:
        state.valid && !!this.scan?.complete && !state.error && !this.scan.issues.length,
      defaultRepoId: (repos.find((repo) => repo.available) ?? repos[0])?.id,
      read: this,
    };
  }
  dispose(): void {
    this.stopDiscovery?.();
    this.stopDiscovery = undefined;
    this.discovery.dispose();
    clearInterval(this.discoveryTimer);
    this.discoveryTimer = undefined;
    for (const status of this.statuses.values()) status.dispose();
    for (const handle of this.dependencies.keys()) handle.dispose();
  }
}

export function useRepoRead<T>(
  repoId: string,
  discovery: RepoReadPrerequisite,
  options: ReadOptions<T>,
): ReturnType<typeof useRead<T>> {
  const registration = useMemo<ReadRegistration>(
    () => ({
      register: (input) => discovery.register(repoId, input),
      update: (handle, input) => discovery.update(handle, repoId, input),
      dispose: (handle) => discovery.forget(handle),
    }),
    [repoId, discovery],
  );
  return useRead(options, registration);
}

export function useRepos(
  deviceId: string,
  workspaceId: string,
  online: boolean,
  visibility: { files: boolean; git: boolean; diff: boolean },
  selectedRepoId: string | undefined,
  resourceFor: (repoId: string) => object,
  memory?: WorkspaceDiscoveryMemory,
): WorkspaceGitView & { markerStatus?: GitStatus } {
  const [state] = useState(
    () =>
      new WorkspaceGitState(
        deviceId,
        workspaceId,
        readController,
        memory
          ? {
              memory,
              connection: () => currentDiscoveryConnection(deviceId, browserConnection.snapshot()),
            }
          : undefined,
      ),
  );
  useSyncExternalStore(state.subscribe, state.snapshot);
  const view = state.view();
  const repoId = selectedRepoId ?? view.defaultRepoId;
  const status = repoId ? state.status(repoId, resourceFor(repoId)) : undefined;
  useSyncExternalStore(status?.subscribe ?? subscribeNothing, status?.snapshot ?? emptySnapshot);
  useLayoutEffect(() => {
    state.updateVisibility({
      online,
      files: visibility.files,
      git: visibility.git || visibility.diff,
    });
    state.updateSelectedStatus({
      repoId,
      resource: repoId ? resourceFor(repoId) : undefined,
      active: online && (visibility.files || visibility.git || visibility.diff),
      panels: { files: visibility.files, git: visibility.git },
    });
  });
  useLayoutEffect(() => () => state.dispose(), [state]);
  return { ...view, markerStatus: status?.markers() };
}

function subscribeNothing(): () => void {
  return () => {};
}
function emptySnapshot(): number {
  return 0;
}
