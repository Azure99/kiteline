import { useLayoutEffect, useSyncExternalStore } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { GitStatus } from "@kiteline/shared/protocol";
import { ApiError, rpc } from "../lib/api";
import { reconcileSelection, withoutSelection, type ChangeSelection } from "./selection";
import { GitReadRefresh } from "./automatic-refresh";
import { isConnectionFailure } from "../lib/read-failure";
import type { ReadHandle, ReadIO, ReadOptions, ReadSnapshot } from "../lib/read-controller";
import type { RepoReadPrerequisite } from "./use-repos";

type StatusRead =
  | { mode: "refresh" }
  | { mode: "page"; offset: number; expectedListToken?: string; visited: number[] };

interface StatusPage {
  value: GitStatus;
  visited: number[];
}

interface PageTarget {
  offset: number;
  expectedListToken?: string;
  visited: number[];
}

export interface GitStatusView extends ReadSnapshot {
  value?: GitStatus;
  notice: ChangeSelection[];
  selected: ChangeSelection[];
  setSelected: Dispatch<SetStateAction<ChangeSelection[]>>;
  consume(completed: ChangeSelection[]): void;
  load(read: StatusRead): Promise<void>;
  previous(): void;
  next(): void;
}

export class GitStatusState {
  private current?: StatusPage;
  private requestedPage?: PageTarget;
  private selected: ChangeSelection[] = [];
  private notice: ChangeSelection[] = [];
  private listeners = new Set<() => void>();
  private version = 0;
  readonly handle: ReadHandle;
  private automatic: GitReadRefresh;
  private detachAutomatic?: () => void;

  constructor(
    private deviceId: string,
    private workspaceId: string,
    private repoId: string,
    private resource: object,
    private discovery: RepoReadPrerequisite,
  ) {
    this.automatic = new GitReadRefresh({ deviceId, workspaceId, repoId });
    this.handle = discovery.register(repoId, this.options({ enabled: false }));
    this.detachAutomatic = this.automatic.attach(this.handle);
    this.handle.subscribe(this.notify);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);

    return () => this.listeners.delete(listener);
  };

  snapshot = (): number => this.version;
  private notify = (): void => {
    this.version++;
    for (const listener of this.listeners) {
      listener();
    }
  };

  private shownTarget(): PageTarget {
    return { offset: this.current?.value.offset ?? 0, visited: this.current?.visited ?? [] };
  }

  private receive = (page: StatusPage): void => {
    const retained = reconcileSelection(this.selected, this.current?.value, page.value);
    const removed = withoutSelection(this.selected, retained);

    if (removed.length && this.selected.length > 1) {
      this.notice = [...withoutSelection(this.notice, removed), ...removed];
    }

    if (removed.length) {
      this.selected = retained;
    }

    // Identical status reads are common while editing a file that is already modified.
    const previous = this.current?.value.entries;

    if (previous && JSON.stringify(previous) === JSON.stringify(page.value.entries)) {
      page.value.entries = previous;
    }

    this.current = {
      value: page.value,
      visited: page.visited.filter((offset) => offset < page.value.offset),
    };

    this.requestedPage = undefined;
    this.notify();
  };

  private async readStatus(io: ReadIO): Promise<StatusPage> {
    const finish = this.automatic.readStarted();

    try {
      return await this.readStatusPage(io);
    } finally {
      finish();
    }
  }

  private async readStatusPage({ signal }: ReadIO): Promise<StatusPage> {
    let page = this.requestedPage ?? this.shownTarget();

    while (true) {
      const expectedListToken = page.expectedListToken;
      let value: GitStatus;

      try {
        const request = rpc(
          this.deviceId,
          "git.status",
          {
            workspaceId: this.workspaceId,
            repoId: this.repoId,
            offset: page.offset,
            expectedListToken,
          },
          signal,
        );

        delete page.expectedListToken;
        value = await request;
      } catch (error) {
        if (signal.aborted) {
          throw error;
        }

        if (!expectedListToken || !(error instanceof ApiError) || error.code !== "conflict") {
          throw error;
        }

        page = this.shownTarget();
        this.requestedPage = page;
        continue;
      }

      if (value.offset > 0 && value.offset >= value.totalCount) {
        const offset = [...page.visited].reverse().find((item) => item < value.totalCount) ?? 0;

        page = { offset, visited: page.visited.filter((item) => item < offset) };
        this.requestedPage = page;
        continue;
      }

      return { value, visited: page.visited };
    }
  }

  private options({ enabled }: { enabled: boolean }): ReadOptions<StatusPage> {
    return {
      enabled,
      dependencies: [this.deviceId, this.workspaceId, this.repoId],
      resource: this.resource,
      read: (io) => this.readStatus(io),
      receive: this.receive,
      foreground: this.automatic.request,
      cancelled: this.automatic.cancelled,
    };
  }

  updateEnabled({ enabled }: { enabled: boolean }): void {
    // StrictMode reruns setup after cleanup on this same status owner.
    this.detachAutomatic ??= this.automatic.attach(this.handle);
    this.discovery.update(this.handle, this.repoId, this.options({ enabled }));
  }

  refreshForPanelOpen(): void {
    if (this.handle.snapshot().busy) {
      return;
    }

    if (!this.handle.enabled) {
      return;
    }

    this.automatic.cancelPending();
    this.handle.queueRefresh();
  }

  dispose(): void {
    this.detachAutomatic?.();
    this.detachAutomatic = undefined;
  }

  markers(): GitStatus | undefined {
    const error = this.handle.snapshot().error;

    if (error && !isConnectionFailure(error)) {
      return undefined;
    }

    return this.current?.value;
  }

  load = (read: StatusRead): Promise<void> => {
    this.notice = [];
    this.requestedPage = read.mode === "page" ? { ...read } : undefined;
    if (read.mode === "page") {
      this.selected = [];
    }

    this.notify();

    return this.handle.refresh();
  };

  setSelected: Dispatch<SetStateAction<ChangeSelection[]>> = (next): void => {
    this.notice = [];
    this.selected = typeof next === "function" ? next(this.selected) : next;
    this.notify();
  };

  clearSelection(): void {
    this.selected = [];
    this.notice = [];
    this.notify();
  }

  consume = (completed: ChangeSelection[]): void => {
    this.selected = withoutSelection(this.selected, completed);
    this.notice = withoutSelection(this.notice, completed);
    this.notify();
  };

  previous = (): void => {
    const visited = this.current?.visited.slice() ?? [];
    const offset = visited.pop() ?? 0;

    void this.load({
      mode: "page",
      offset,
      visited,
      expectedListToken: this.current?.value.listToken,
    });
  };

  next = (): void => {
    const value = this.current?.value;

    if (value?.nextOffset === undefined) {
      return;
    }

    void this.load({
      mode: "page",
      offset: value.nextOffset,
      expectedListToken: value.listToken,
      visited: [...(this.current?.visited ?? []), value.offset],
    });
  };

  view(): GitStatusView {
    return {
      value: this.current?.value,
      ...this.handle.snapshot(),
      notice: this.notice,
      selected: this.selected,
      setSelected: this.setSelected,
      consume: this.consume,
      load: this.load,
      previous: this.previous,
      next: this.next,
    };
  }
}

export function useGitStatus(repoId: string, discovery: RepoReadPrerequisite): GitStatusView {
  const state = discovery.status(repoId);

  useSyncExternalStore(state.subscribe, state.snapshot);

  useLayoutEffect(
    () => () => {
      state.clearSelection();
    },
    [state],
  );

  return state.view();
}
