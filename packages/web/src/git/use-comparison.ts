import type { GitComparison, GitComparisonBase } from "@kiteline/shared/protocol";
import { ApiError, rpc } from "../lib/api";
import type { ReadHandle, ReadIO, ReadOptions } from "../lib/read-controller";
import { GitReadRefresh } from "./automatic-refresh";

export interface ComparisonSelection {
  baseRef?: string;
}

export interface GitComparisonView {
  value?: GitComparison;
  bases: GitComparisonBase[];
  basesTruncated: boolean;
  defaultBaseRef?: string;
  selectedBaseRef?: string;
}

interface ComparisonPageTarget {
  baseRef: string;
  offset: number;
  expectedListToken?: string;
}

interface ComparisonReadResult {
  comparison: GitComparison;
  pages: number;
}

export class GitComparisonState {
  private value?: GitComparison;
  private bases: GitComparisonBase[] = [];
  private basesTruncated: boolean = false;
  private defaultBaseRef?: string;
  private requestedPage?: ComparisonPageTarget;
  private requestedPages = 1;
  private loadedPages = 0;
  private reader?: ReadHandle;
  private listeners = new Set<() => void>();
  private version = 0;
  private automatic: GitReadRefresh;

  constructor(
    private deviceId: string,
    private workspaceId: string,
    private repoId: string,
    private resource: object,
    private selection: ComparisonSelection,
  ) {
    this.automatic = new GitReadRefresh({ deviceId, workspaceId, repoId });
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);

    return () => this.listeners.delete(listener);
  };

  snapshot = (): number => this.version;

  private notify(): void {
    this.version++;
    for (const listener of this.listeners) {
      listener();
    }
  }

  attachReader(reader: ReadHandle): () => void {
    this.reader = reader;
    const detach = this.automatic.attach(reader);

    return () => {
      detach();
      this.reader = undefined;
    };
  }

  private updateBaseMenu(comparison: GitComparison): void {
    this.bases = comparison.bases;
    this.basesTruncated = comparison.basesTruncated;
    this.defaultBaseRef = comparison.defaultBaseRef;
  }

  private clearWindow(): void {
    this.value = undefined;
    this.requestedPage = undefined;
    this.requestedPages = 1;
    this.loadedPages = 0;
    this.notify();
  }

  chooseBase = (baseRef: string): void => {
    if (baseRef === (this.selection.baseRef ?? this.value?.baseRef)) {
      return;
    }

    this.selection.baseRef = baseRef;
    this.clearWindow();
  };

  refresh = (): Promise<void> => {
    this.requestedPage = undefined;
    this.requestedPages = 1;

    return this.reader?.refresh() ?? Promise.resolve();
  };

  loadMore = (): Promise<void> => {
    if (!this.value?.baseRef || this.value.nextOffset === undefined) {
      return Promise.resolve();
    }

    this.requestedPage = {
      baseRef: this.value.baseRef,
      offset: this.value.nextOffset,
      expectedListToken: this.value.listToken,
    };

    this.requestedPages = this.loadedPages + 1;

    return this.reader?.refresh() ?? Promise.resolve();
  };

  private async readComparison(
    io: ReadIO,
    selectedBaseRef: string | undefined,
  ): Promise<ComparisonReadResult> {
    const finishRead = this.automatic.readStarted();
    const target = io.recovered ? undefined : this.requestedPage;
    let baseRef = target?.baseRef ?? selectedBaseRef;
    let offset = target?.offset ?? 0;
    let expectedListToken = target?.expectedListToken;
    let files = target ? (this.value?.files ?? []) : [];
    let pages = target ? this.loadedPages : 0;
    let remainingPages = io.recovered ? this.requestedPages : 1;

    try {
      while (true) {
        let comparison: GitComparison;

        try {
          comparison = await rpc(
            this.deviceId,
            "git.compare",
            {
              workspaceId: this.workspaceId,
              repoId: this.repoId,
              baseRef,
              offset,
              expectedListToken,
            },
            io.signal,
          );
        } catch (error) {
          if (io.signal.aborted) {
            throw error;
          }

          if (baseRef && error instanceof ApiError && error.code === "invalid_argument") {
            const available = await rpc(
              this.deviceId,
              "git.compare",
              { workspaceId: this.workspaceId, repoId: this.repoId },
              io.signal,
            );

            if (!available.bases.some((base) => base.ref === baseRef)) {
              io.commit(() => {
                this.updateBaseMenu(available);
                this.notify();
              });
            }

            throw error;
          }

          if (!expectedListToken || !(error instanceof ApiError) || error.code !== "conflict") {
            throw error;
          }

          if (!io.commit(() => this.clearWindow())) {
            throw io.signal.reason;
          }

          baseRef = selectedBaseRef;
          offset = 0;
          expectedListToken = undefined;
          files = [];
          pages = 0;
          remainingPages = 1;
          continue;
        }

        files = [...files, ...comparison.files];
        pages++;
        remainingPages--;
        if (remainingPages === 0 || comparison.nextOffset === undefined) {
          return { comparison: { ...comparison, files }, pages };
        }

        baseRef = comparison.baseRef;
        offset = comparison.nextOffset;
        expectedListToken = comparison.listToken;
      }
    } finally {
      finishRead();
    }
  }

  options({ enabled }: { enabled: boolean }): ReadOptions<ComparisonReadResult> {
    const baseRef = this.selection.baseRef;

    return {
      enabled,
      dependencies: [this.deviceId, this.workspaceId, this.repoId, baseRef],
      resource: this.resource,
      foreground: this.automatic.request,
      cancelled: this.automatic.cancelled,
      read: (io) => this.readComparison(io, baseRef),
      receive: ({ comparison, pages }) => {
        this.value = comparison;
        this.updateBaseMenu(comparison);
        this.loadedPages = pages;
        this.requestedPages = pages;
        this.requestedPage = undefined;
        this.notify();
      },
    };
  }

  view(): GitComparisonView {
    return {
      value: this.value,
      bases: this.bases,
      basesTruncated: this.basesTruncated,
      defaultBaseRef: this.defaultBaseRef,
      selectedBaseRef: this.selection.baseRef ?? this.value?.baseRef,
    };
  }
}
