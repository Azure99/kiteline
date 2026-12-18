import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { WorkerOptions } from "node:worker_threads";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { WorkspaceEvent } from "@kiteline/shared/protocol";
import type { WatchFailureWorkerInput } from "./support/watch-failure-worker.ts";

interface WorkerFailureCase {
  scenario: "throw" | "exit";
  reason: string;
}

const fixture = vi.hoisted((): { input: WatchFailureWorkerInput | undefined } => ({
  input: undefined,
}));

vi.mock("node:worker_threads", async (original) => {
  const actual = await original<typeof import("node:worker_threads")>();

  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(path: string | URL, options?: WorkerOptions) {
        if (fixture.input === undefined) {
          super(path, options);

          return;
        }

        super(new URL("./support/watch-failure-worker.ts", import.meta.url), {
          ...options,
          workerData: fixture.input,
        });
      }
    },
  };
});

import { WorkspaceWatches } from "../src/watches.js";

test.skipIf(process.platform !== "linux").each(["unreadable", "invalid"])(
  "a workspace can watch files when the inotify quota is %s",
  async (quota: string): Promise<void> => {
    const root: string = await mkdtemp(join(tmpdir(), "kiteline-watch-quota-"));
    const events: WorkspaceEvent[] = [];
    const watches = new WorkspaceWatches((event) => events.push(event));

    try {
      const quotaPath: string = join(root, "quota");

      if (quota === "invalid") {
        await writeFile(quotaPath, "invalid");
      }

      fixture.input = { scenario: "quota", quotaPath };
      watches.set([{ id: "a", name: "a", path: root }]);

      await expect
        .poll(() => events, { timeout: 5000 })
        .toContainEqual({ type: "watch.status", workspaceId: "a", status: "normal" });

      expect(
        events.some((event) => event.type === "watch.status" && event.status === "degraded"),
      ).toBe(false);
    } finally {
      fixture.input = undefined;
      await watches.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

const workerFailures: WorkerFailureCase[] = [
  { scenario: "throw", reason: "watch fixture failed" },
  { scenario: "exit", reason: "File watcher exited unexpectedly (0)" },
];

test.skipIf(process.platform !== "linux").each(workerFailures)(
  "worker failure reports degradation and allows explicit resubscription: $scenario",
  async ({ scenario, reason }: WorkerFailureCase): Promise<void> => {
    const root: string = await mkdtemp(join(tmpdir(), "kiteline-watch-failure-"));
    const events: WorkspaceEvent[] = [];
    const watches = new WorkspaceWatches((event) => events.push(event));
    const workspaces = [{ id: "a", name: "a", path: root }];

    try {
      fixture.input = { scenario };
      watches.set(workspaces);

      await expect
        .poll(() => events, { timeout: 5000 })
        .toEqual([{ type: "watch.status", workspaceId: "a", status: "degraded", reason }]);

      await watches.close();
      fixture.input = undefined;
      events.length = 0;
      watches.set(workspaces);

      await expect
        .poll(
          () => events.some((event) => event.type === "watch.status" && event.status === "normal"),
          { timeout: 5000 },
        )
        .toBe(true);
    } finally {
      fixture.input = undefined;
      await watches.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
