import { createReadControllerFixture, type ReadControllerFixture } from "./support/read-controller";
import { serveRpc, succeed } from "./support/rpc-http";
import { afterEach, expect, test, vi } from "vitest";
import {
  type GitReview,
  type ProgramStatusRecord,
  type Repo,
  type Session,
  type SnapshotResult,
  type TerminalScreen,
} from "@kiteline/shared/protocol";
import { ApiError } from "../src/lib/api";
import { type ReadHandle } from "../src/lib/read-controller";
import { discardReviewOptions } from "../src/git/change-actions";
import { WorkspaceGitState } from "../src/git/use-repos";
import { ProgramRecordsEntry, type RecordsReading } from "../src/devices/workspace-badge";
import type { TerminalStatus } from "../src/devices/workspace-status";
import { deferred } from "./connection-transport";

const handles: ReadHandle[] = [];
const hosts: ReadControllerFixture[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) {
    handle.detach();
  }

  for (const host of hosts.splice(0)) {
    host.dispose();
  }

  vi.unstubAllGlobals();
});

interface ReadConsumerHost extends ReadControllerFixture {
  healthy(value: boolean): void;
  visible(value: boolean): void;
}

function readerHost(): ReadConsumerHost {
  let healthy = true;
  const page = createReadControllerFixture({ confirmConnection: async () => healthy });

  hosts.push(page);

  return {
    ...page,
    healthy(value: boolean): void {
      healthy = value;
    },
    visible: page.setVisible,
  };
}

const target = { deviceId: "device", workspaceId: "workspace", repoId: "repo" };

const repository: Repo = {
  id: target.repoId,
  path: ".",
  rootPath: "/workspace",
  gitDir: "/workspace/.git",
  commonDir: "/workspace/.git",
  linked: false,
  available: true,
};

const session: Session = {
  id: "terminal",
  workspaceId: target.workspaceId,
  name: "Terminal",
  createdAt: "2026-12-11T00:00:00Z",
  historyLines: 5000,
  state: "running",
  webStatus: "available",
  programStatus: { states: ["working"], records: 1 },
};

function screen(programStatus: ProgramStatusRecord[]): TerminalScreen {
  return {
    position: { epoch: "recording", seq: 1 },
    input: { epoch: "recording", inputSeq: 0 },
    cols: 80,
    rows: 24,
    active: "normal",
    cursor: { x: 0, y: 0, visible: true },
    screen: [],
    synchronizedOutput: false,
    programStatus,
  };
}

function snapshot(programStatus: ProgramStatusRecord[]): SnapshotResult {
  return { ...screen(programStatus), reason: "full" };
}

const terminal: TerminalStatus = {
  deviceId: target.deviceId,
  workspaceId: target.workspaceId,
  sessionId: session.id,
  name: session.name,
  current: true,
};

test("discard preview retains old data but loses confirmation permission after a quiet recovery failure", async () => {
  const host = readerHost();

  const git = new WorkspaceGitState(target.deviceId, target.workspaceId, {
    controller: host.controller,
    resourceFor: () => ({}),
  });

  const discovery = git.discovery;
  const resource = {};
  let review: GitReview | undefined;
  let token = "accepted-review";
  let mode: "connection" | "success" | "rejected" = "connection";
  let discoveryGate: ReturnType<typeof deferred<void>> | undefined;
  const discoveryReceived = deferred<void>();
  let reviews = 0;

  await serveRpc(
    (request, response) => {
      if (request.method === "repos.discover") {
        const finish = () =>
          succeed(response, request, { repos: [repository], complete: true, issues: [] });

        if (discoveryGate) {
          void discoveryGate.promise.then(finish);
          discoveryReceived.resolve();
        } else {
          finish();
        }

        return;
      }

      expect(request.method).toBe("git.review");
      reviews++;
      if (mode === "connection") {
        response.destroy();
      } else if (mode === "rejected") {
        response.end(
          JSON.stringify({
            id: request.id,
            outcome: "failed",
            error: {
              code: "conflict",
              message: "The reviewed paths changed",
            },
          }),
        );
      } else {
        succeed(response, request, {
          paths: ["tracked.txt"],
          summary: [{ path: "tracked.txt", action: "restore" }],
          reviewToken: token,
        });
      }
    },
    async () => {
      git.updateView({ online: true, files: false, git: true });

      const preview = git.register(
        target.repoId,
        discardReviewOptions({
          enabled: true,
          target,
          paths: ["tracked.txt"],
          scope: "worktree",
          resource,
          updateReview(select) {
            review = select(review);
          },
        }),
      );

      handles.push(discovery, preview);
      await discovery.idle();
      await preview.idle();
      expect(preview.snapshot().error).toMatchObject({ category: "connection" });
      mode = "success";
      await preview.refresh();
      const accepted = review;

      expect(accepted?.reviewToken).toBe("accepted-review");
      expect(preview.snapshot().valid).toBe(true);

      mode = "connection";
      host.healthy(false);
      discoveryGate = deferred<void>();
      host.recover();
      await discoveryReceived.promise;
      expect(reviews).toBe(2);
      expect(preview.snapshot().valid).toBe(false);
      discoveryGate.resolve();
      discoveryGate = undefined;
      await discovery.idle();
      await preview.idle();
      expect(review).toBe(accepted);
      expect(preview.snapshot().valid).toBe(false);
      expect(preview.snapshot().error).toBeUndefined();

      mode = "rejected";
      host.recover();
      await discovery.idle();
      await preview.idle();
      expect(preview.snapshot().error).toMatchObject({ code: "conflict", category: "response" });
      mode = "success";
      token = "same-path-new-content";
      const finishWrite = host.controller.beginWrite(resource);
      const beforeWriteFinished = reviews;

      host.recover();
      await discovery.idle();
      await preview.idle();
      expect(reviews).toBe(beforeWriteFinished + 1);
      await finishWrite();
      expect(preview.snapshot().valid).toBe(true);
      expect(preview.snapshot().error).toBeUndefined();
      expect(review?.reviewToken).toBe("accepted-review");
    },
  );
});

test("fixed program records survive ordinary visible reads and replace only after recovery, preserving snapshotError", async () => {
  const host = readerHost();
  let details: ReadHandle;
  const entryReading = new ProgramRecordsEntry();
  let reading: RecordsReading | undefined;
  let mode: "connection" | "success" | "ended" = "connection";
  let snapshots = 0;

  await serveRpc(
    (request, response) => {
      expect(request.method).toBe("sessions.snapshot");
      snapshots++;
      if (mode === "connection") {
        response.destroy();
      } else if (mode === "ended") {
        const ended: SnapshotResult = {
          reason: "ended",
          exitCode: 0,
          explicit: false,
          snapshot: screen([{ id: "root", state: "working", msg: "Body B" }]),
          snapshotError: {
            code: "recording_unavailable",
            message: "Recorder reported incomplete data",
          },
        };

        succeed(response, request, ended);
      } else {
        succeed(response, request, snapshot([{ id: "root", state: "working", msg: "Body A" }]));
      }
    },
    async () => {
      details = host.register(
        entryReading.readOptions({
          terminal,
          revision: "",
          receive(value) {
            reading = value;
          },
        }),
      );

      await details.idle();
      expect(details.snapshot().error).toMatchObject({ category: "connection" });
      mode = "success";
      await details.refresh();
      const accepted = reading;

      expect(accepted?.records?.[0]?.msg).toBe("Body A");
      expect(snapshots).toBe(2);

      details.update(
        entryReading.readOptions({
          terminal,
          revision: "",
          receive(value) {
            reading = value;
          },
        }),
      );

      host.visible(false);
      host.visible(true);
      await details.idle();
      expect(snapshots).toBe(2);
      expect(reading).toBe(accepted);

      mode = "connection";
      host.healthy(false);
      host.recover();
      await details.idle();
      expect(snapshots).toBe(3);
      expect(reading).toBe(accepted);
      expect(details.snapshot().error).toBeUndefined();
      expect(entryReading.current).toBeUndefined();
      mode = "ended";
      host.recover();
      await details.idle();
      expect(reading?.records?.[0]?.msg).toBe("Body B");
      expect(reading?.error).toMatchObject({ code: "recording_unavailable" });
      expect(details.snapshot().valid).toBe(true);
      expect(details.snapshot().error).toBeUndefined();
      expect(entryReading.current).toBe(reading);
    },
  );
});

test("opening a fixed detail adopts its accepted row payload and business diagnostic without another snapshot", async () => {
  const host = readerHost();
  let details: ReadHandle;

  const seed: RecordsReading = {
    records: [{ id: "root", state: "working", msg: "Accepted row" }],
    error: new ApiError("recording_unavailable", "A trusted ended snapshot was incomplete"),
  };

  const entryReading = new ProgramRecordsEntry(seed);
  let reading: RecordsReading | undefined;
  const methods: string[] = [];

  await serveRpc(
    (request, response) => {
      methods.push(request.method);
      succeed(response, request, { sessions: [session] });
    },
    async () => {
      details = host.register(
        entryReading.readOptions({
          terminal,
          revision: "",
          receive(value) {
            reading = value;
          },
        }),
      );

      await details.idle();
      expect(methods).toEqual([]);
      expect(reading).toBe(seed);
      expect(reading?.error).toBe(seed.error);
      expect(details.snapshot().valid).toBe(true);
      expect(details.snapshot().error).toBeUndefined();
    },
  );
});
