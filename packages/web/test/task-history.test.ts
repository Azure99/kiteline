import { afterEach, expect, test, vi } from "vitest";
import type { TaskRunSummary } from "@kiteline/shared/protocol";
import { taskLimits } from "../../agent/src/limits";
import { TaskHistory, type TaskHistoryResult } from "../src/tasks/task-history";
import { ReadController } from "../src/lib/read-controller";
import { serveRpc, succeed } from "./support/rpc-http";

afterEach(() => vi.unstubAllGlobals());

const taskId = "scheduled-task";
const pageEntries = taskLimits.pageEntries;

const allRuns: TaskRunSummary[] = Array.from({ length: pageEntries * 3 }, (_, index) => ({
  id: `run-${index}`,
  taskId,
  acceptedAt: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
  trigger: "scheduled",
  state: "succeeded",
  exitCode: 0,
}));

test("More targets survive failed retries and connection recovery, and are consumed after success", async () => {
  const offsets: number[] = [];
  let retainedRuns = allRuns;
  let rejectPages = true;

  await serveRpc(
    (request, response) => {
      const offset = Number(request.params.offset ?? 0);

      offsets.push(offset);
      if (offset > 0 && rejectPages) {
        response.setHeader("content-type", "application/json");

        response.end(
          JSON.stringify({
            id: request.id,
            outcome: "failed",
            error: { code: "busy", message: "History is busy" },
          }),
        );

        return;
      }

      succeed(response, request, {
        items: retainedRuns.slice(offset, offset + pageEntries),
        offset,
        total: retainedRuns.length,
      });
    },
    async () => {
      const events = new EventTarget();

      const controller = new ReadController({
        visible: () => true,
        subscribe(recover) {
          events.addEventListener("recover", recover);

          return () => events.removeEventListener("recover", recover);
        },
      });

      const pages = new TaskHistory("device", taskId);
      let shown: TaskHistoryResult | undefined;

      const handle = controller.register({
        enabled: true,
        read: ({ signal }) => pages.read(shown?.items.length ?? 0, signal),
        receive(history) {
          pages.consumeMoreTarget();
          shown = history;
        },
      });

      try {
        await handle.idle();
        expect(shown?.items).toHaveLength(pageEntries);
        pages.requestMore(shown?.items.length ?? 0);
        await handle.refresh();
        expect(shown?.items).toHaveLength(pageEntries);
        expect(handle.snapshot().error).toMatchObject({ code: "busy" });
        await handle.refresh();
        expect(offsets.slice(-2)).toEqual([0, pageEntries]);

        rejectPages = false;
        events.dispatchEvent(new Event("recover"));
        await handle.idle();
        expect(offsets.slice(-2)).toEqual([0, pageEntries]);
        expect(shown?.items).toHaveLength(pageEntries * 2);

        retainedRuns = allRuns.slice(0, pageEntries - 1);
        pages.requestMore(shown?.items.length ?? 0);
        await handle.refresh();
        expect(shown?.items).toHaveLength(pageEntries - 1);
        const beforeRefresh = offsets.length;

        retainedRuns = allRuns;
        await handle.refresh();
        expect(offsets.slice(beforeRefresh)).toEqual([0]);
        expect(shown?.items).toHaveLength(pageEntries);
      } finally {
        handle.detach();
      }
    },
  );
});
