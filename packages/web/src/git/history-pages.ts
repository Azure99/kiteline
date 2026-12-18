import type { GitHistory } from "@kiteline/shared/protocol";
import { rpc } from "../lib/api";
import type { ReadIO } from "../lib/read-controller";

interface HistoryTarget {
  anchor?: string;
  offset: number;
  visited: number[];
}

export interface HistoryPage {
  value: GitHistory;
  offset: number;
  visited: number[];
}

export class HistoryPages {
  private shown?: HistoryPage;
  private requested?: HistoryTarget;

  constructor(
    private deviceId: string,
    private workspaceId: string,
    private repoId: string,
  ) {}

  read = async ({ signal }: ReadIO, headOid?: string | null): Promise<HistoryPage> => {
    let position: HistoryTarget = this.requested ?? {
      anchor: this.shown?.value.anchorOid,
      offset: this.shown?.offset ?? 0,
      visited: this.shown?.visited ?? [],
    };

    if (
      !this.requested &&
      position.offset === 0 &&
      headOid !== undefined &&
      position.anchor !== (headOid ?? undefined)
    ) {
      position = { ...position, anchor: undefined };
    }

    const value = await rpc(
      this.deviceId,
      "git.history",
      {
        workspaceId: this.workspaceId,
        repoId: this.repoId,
        anchorOid: position.anchor,
        offset: position.offset,
      },
      signal,
    );

    return { value, offset: position.offset, visited: position.visited };
  };

  receive(page: HistoryPage): void {
    this.shown = page;
    this.requested = undefined;
  }

  first(): void {
    this.requested = { offset: 0, visited: [] };
  }

  previous(): void {
    const offset = this.shown?.visited.at(-1) ?? 0;

    this.requested = {
      anchor: offset === 0 ? undefined : this.shown?.value.anchorOid,
      offset,
      visited: this.shown?.visited.slice(0, -1) ?? [],
    };
  }

  next(): void {
    if (this.shown?.value.nextOffset === undefined) {
      return;
    }

    this.requested = {
      anchor: this.shown.value.anchorOid,
      offset: this.shown.value.nextOffset,
      visited: [...this.shown.visited, this.shown.offset],
    };
  }
}
