import type { RpcResult } from "@kiteline/shared/protocol";
import { rpc } from "../lib/api";

export type TaskHistoryResult = Pick<RpcResult<"runs.list">, "items" | "total">;

export class TaskHistory {
  private requestedLength?: number;

  constructor(
    private deviceId: string,
    private taskId: string,
  ) {}

  requestMore(shownLength: number): void {
    this.requestedLength = shownLength + 1;
  }

  async read(shownLength: number, signal: AbortSignal): Promise<TaskHistoryResult> {
    const targetLength = Math.max(shownLength, this.requestedLength ?? 0);
    const firstPage = await rpc(this.deviceId, "runs.list", { taskId: this.taskId }, signal);
    let items = firstPage.items;
    let total = firstPage.total;

    while (items.length < Math.min(targetLength, total)) {
      const page = await rpc(
        this.deviceId,
        "runs.list",
        { taskId: this.taskId, offset: items.length },
        signal,
      );

      items = [...items, ...page.items];
      total = page.total;
    }

    return { items, total };
  }

  consumeMoreTarget(): void {
    this.requestedLength = undefined;
  }
}
