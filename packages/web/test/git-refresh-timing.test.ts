import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  record,
  string,
  type GitStatus,
  type Repo,
  type RepoDiscovery,
  type RpcResult,
} from "@kiteline/shared/protocol";
import { WorkspaceGitState } from "../src/git/use-repos";
import type { GitStatusState } from "../src/git/use-status";
import { createReadControllerFixture } from "./support/read-controller";
import { deferred } from "./connection-transport";

const deviceId = "development-device";
const workspaceId = "application";

const application: Repo = {
  id: "application",
  path: ".",
  rootPath: "/projects/application",
  gitDir: "/projects/application/.git",
  commonDir: "/projects/application/.git",
  linked: false,
  available: true,
};

const library: Repo = {
  id: "library",
  path: "packages/library",
  rootPath: "/projects/application/packages/library",
  gitDir: "/projects/application/packages/library/.git",
  commonDir: "/projects/application/packages/library/.git",
  linked: false,
  available: true,
};

const discovered: RepoDiscovery = {
  repos: [application, library],
  complete: true,
  issues: [],
};

const cleanStatus: GitStatus = {
  head: { symbolicRef: "refs/heads/main", oid: "a".repeat(40) },
  branch: "main",
  entries: [],
  offset: 0,
  totalCount: 0,
  listToken: "clean-working-tree",
  stagedCount: 0,
  hasConflicts: false,
  truncated: false,
};

interface RecordedRpc {
  method: string;
  params: Record<string, unknown>;
  startedAt: number;
  signal: AbortSignal | null | undefined;
}

type GitReply = RepoDiscovery | GitStatus | RpcResult<"git.branches">;

interface GitTimingFixture {
  state: WorkspaceGitState;
  status: GitStatusState;
  requests: RecordedRpc[];
  foreground(): void;
  hide(): void;
  recover(): void;
  workspaceChanged(): void;
  showPanels(visibility: { files: boolean; git: boolean; diff?: boolean }): void;
}

const states: WorkspaceGitState[] = [];

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"],
  });

  vi.stubGlobal("window", new EventTarget());
});

afterEach(() => {
  for (const state of states.splice(0)) {
    state.dispose();
  }

  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function responseFor(request: RecordedRpc): GitReply {
  switch (request.method) {
    case "repos.discover":
      return discovered;
    case "git.status":
      return cleanStatus;
    case "git.branches":
      return { branches: [] };
    default:
      throw new Error(`Unexpected Git timing request: ${request.method}`);
  }
}

function serveGitRequests(
  respond: (request: RecordedRpc) => GitReply | Promise<GitReply> = responseFor,
): GitTimingFixture {
  const requests: RecordedRpc[] = [];

  vi.stubGlobal("fetch", async (path: RequestInfo | URL, options?: RequestInit) => {
    expect(new URL(String(path), "http://kiteline.test").pathname).toBe(
      `/api/devices/${deviceId}/rpc`,
    );

    expect(options?.method).toBe("POST");
    const input = record(JSON.parse(String(options?.body)));

    const request: RecordedRpc = {
      method: string(input.method),
      params: record(input.params),
      startedAt: performance.now(),
      signal: options?.signal,
    };

    requests.push(request);
    const result = await respond(request);

    return new Response(JSON.stringify({ id: string(input.id), outcome: "succeeded", result }), {
      headers: { "content-type": "application/json" },
    });
  });

  const page = createReadControllerFixture();
  const controller = page.controller;

  const state = new WorkspaceGitState(deviceId, workspaceId, {
    controller,
    resourceFor: () => ({}),
  });

  states.push(state);

  return {
    state,
    status: state.status(application.id),
    requests,
    showPanels({ files, git, diff = false }): void {
      state.updateView({ online: true, files, git, diff, repoId: application.id });
    },
    foreground: page.show,
    hide: page.hide,
    recover: page.recover,
    workspaceChanged(): void {
      window.dispatchEvent(
        new CustomEvent("kiteline:event", {
          detail: { type: "workspace.changed", deviceId, workspaceId },
        }),
      );
    },
  };
}

test("remaining in the file tree refreshes status without rediscovering on foreground, changes or polling", async () => {
  const page = serveGitRequests();

  page.showPanels({ files: true, git: false });
  await page.state.discovery.idle();
  await page.status.handle.idle();

  for (const visit of [1, 2, 3]) {
    page.hide();
    await vi.advanceTimersByTimeAsync(200);
    page.foreground();
    await vi.advanceTimersByTimeAsync(1000);
    await page.status.handle.idle();
    expect(page.requests.filter((request) => request.method === "repos.discover")).toHaveLength(1);
    expect(page.state.found(application.id), `foreground visit ${visit}`).toBe(true);
  }

  page.workspaceChanged();
  await vi.advanceTimersByTimeAsync(32_000);
  await page.status.handle.idle();
  expect(page.requests.filter((request) => request.method === "repos.discover")).toHaveLength(1);

  expect(page.requests.filter((request) => request.method === "git.status").length).toBeGreaterThan(
    1,
  );

  expect(page.status.view().valid).toBe(true);
});

test.each([
  {
    transition: "Files to Git",
    initial: { files: true, git: false },
    next: { files: false, git: true },
  },
  {
    transition: "Git to Files",
    initial: { files: false, git: true },
    next: { files: true, git: false },
  },
  {
    transition: "a visible diff to the Git panel",
    initial: { files: false, git: false, diff: true },
    next: { files: false, git: true, diff: true },
  },
])(
  "opening $transition immediately refreshes the shared status and consumes a waiting automatic refresh",
  async ({ initial, next }) => {
    const panelOpenDelay = 200;
    const minimumAutomaticInterval = 1000;
    const page = serveGitRequests();

    page.showPanels(initial);
    await page.state.discovery.idle();
    await page.status.handle.idle();
    page.foreground();
    await page.state.discovery.idle();
    await vi.advanceTimersByTimeAsync(panelOpenDelay);
    expect(page.requests.filter((request) => request.method === "git.status")).toHaveLength(1);
    page.showPanels(next);
    await page.state.discovery.idle();
    await page.status.handle.idle();

    expect(
      page.requests
        .filter((request) => request.method === "git.status")
        .map((request) => request.startedAt),
    ).toEqual([0, panelOpenDelay]);

    await vi.advanceTimersByTimeAsync(minimumAutomaticInterval);
    expect(page.requests.filter((request) => request.method === "git.status")).toHaveLength(2);
  },
);

test("panel changes reuse an in-flight status without cancelling it or losing a pending automatic read", async () => {
  const finishStatus = deferred<GitStatus>();
  const minimumAutomaticInterval = 1000;
  let statusReads = 0;

  const page = serveGitRequests((request) => {
    if (request.method === "git.status" && statusReads++ === 0) {
      return finishStatus.promise;
    }

    return responseFor(request);
  });

  page.showPanels({ files: true, git: false });
  await page.state.discovery.idle();
  page.foreground();
  page.showPanels({ files: false, git: true });
  page.showPanels({ files: true, git: false });
  await page.state.discovery.idle();
  const statusRequests = page.requests.filter((request) => request.method === "git.status");

  expect(statusRequests).toHaveLength(1);
  expect(statusRequests[0]?.signal?.aborted).toBe(false);
  finishStatus.resolve(cleanStatus);
  await page.status.handle.idle();
  await vi.advanceTimersByTimeAsync(minimumAutomaticInterval - 1);
  expect(page.requests.filter((request) => request.method === "git.status")).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  await page.status.handle.idle();
  expect(page.requests.filter((request) => request.method === "git.status")).toHaveLength(2);
});

test("manual status refresh starts during the automatic waiting interval and consumes its pending refresh", async () => {
  const slowReadDuration = 2500;
  const manualRefreshDelay = 200;
  const finishStatus = deferred<GitStatus>();
  let statusReads = 0;

  const page = serveGitRequests((request) => {
    if (request.method === "git.status") {
      statusReads++;
      if (statusReads === 1) {
        return finishStatus.promise;
      }
    }

    return responseFor(request);
  });

  page.showPanels({ files: true, git: false });
  await page.state.discovery.idle();
  await vi.advanceTimersByTimeAsync(slowReadDuration);
  finishStatus.resolve(cleanStatus);
  await page.status.handle.idle();

  page.foreground();
  await vi.advanceTimersByTimeAsync(manualRefreshDelay);
  await page.status.handle.refresh();

  expect(
    page.requests
      .filter((request) => request.method === "git.status")
      .map((request) => request.startedAt),
  ).toEqual([0, slowReadDuration + manualRefreshDelay]);

  await vi.advanceTimersByTimeAsync(slowReadDuration - manualRefreshDelay);
  expect(page.requests.filter((request) => request.method === "git.status")).toHaveLength(2);
});

test("changing the selected repository reads it immediately once and disables the former status owner", async () => {
  const page = serveGitRequests();

  page.showPanels({ files: true, git: false });
  await page.state.discovery.idle();
  await page.status.handle.idle();

  page.foreground();
  await vi.advanceTimersByTimeAsync(200);
  const libraryStatus = page.state.status(library.id);

  page.state.updateView({
    online: true,
    files: true,
    git: false,
    repoId: library.id,
  });

  await libraryStatus.handle.idle();

  page.state.updateView({
    online: true,
    files: true,
    git: false,
    repoId: library.id,
  });

  await vi.advanceTimersByTimeAsync(1000);

  expect(
    page.requests
      .filter((request) => request.method === "git.status")
      .map((request) => ({ repoId: request.params.repoId, startedAt: request.startedAt })),
  ).toEqual([
    { repoId: application.id, startedAt: 0 },
    { repoId: library.id, startedAt: 200 },
  ]);

  expect(page.status.handle.enabled).toBe(false);
  expect(libraryStatus.handle.enabled).toBe(true);

  page.state.updateView({ online: true, files: false, git: false });
  const requestsBeforeHiding = page.requests.length;

  page.foreground();
  page.workspaceChanged();
  page.recover();
  await vi.advanceTimersByTimeAsync(32_000);
  expect(page.requests).toHaveLength(requestsBeforeHiding);
});

test("setting up the same workspace after cleanup resumes the visible Git discovery interval", async () => {
  const page = serveGitRequests();

  page.showPanels({ files: false, git: true });
  await page.state.discovery.idle();
  page.state.dispose();
  page.showPanels({ files: false, git: true });
  await page.state.discovery.idle();

  const scansAfterSetup = page.requests.filter(
    (request) => request.method === "repos.discover",
  ).length;

  await vi.advanceTimersByTimeAsync(15_000);
  await page.state.discovery.idle();

  expect(page.requests.filter((request) => request.method === "repos.discover")).toHaveLength(
    scansAfterSetup + 1,
  );
});

test("a hidden browser sends no discovery or status even when automatic timers and changes fire", async () => {
  const page = serveGitRequests();

  page.showPanels({ files: false, git: true });
  await page.state.discovery.idle();
  await page.status.handle.idle();

  page.foreground();
  await page.state.discovery.idle();
  page.hide();
  const requestsBeforeHiding = page.requests.length;

  page.workspaceChanged();
  await vi.advanceTimersByTimeAsync(32_000);
  expect(page.requests).toHaveLength(requestsBeforeHiding);
  page.foreground();
  await page.state.discovery.idle();
  await page.status.handle.idle();
  expect(page.requests.filter((request) => request.method === "git.status")).toHaveLength(2);
  expect(page.status.view().valid).toBe(true);
});

test("reopening the file tree retains its completed discovery and immediately refreshes the selected status once", async () => {
  const page = serveGitRequests();

  page.showPanels({ files: true, git: false });
  await page.state.discovery.idle();
  await page.status.handle.idle();
  await vi.advanceTimersByTimeAsync(200);

  page.showPanels({ files: false, git: false });
  expect(page.state.discovery.snapshot().valid).toBe(true);
  expect(page.state.found(application.id)).toBe(true);
  expect(page.status.view().value).toEqual(cleanStatus);
  page.showPanels({ files: true, git: false });
  await page.status.handle.idle();
  await vi.advanceTimersByTimeAsync(0);

  expect(page.requests.map((request) => request.method)).toEqual([
    "repos.discover",
    "git.status",
    "git.status",
  ]);

  expect(page.requests.at(-1)?.startedAt).toBe(200);
  expect(page.status.view()).toMatchObject({ valid: true, value: cleanStatus });
});

test.each([
  { view: "the file tree, then Git during discovery", visibility: { files: true, git: false } },
  { view: "Git directly", visibility: { files: false, git: true } },
])(
  "recovery while panels are hidden resumes exactly one discovery on return to $view",
  async ({ visibility }) => {
    const finishDiscovery = deferred<RepoDiscovery>();
    let holdDiscovery = false;

    const page = serveGitRequests((request) => {
      if (request.method === "repos.discover" && holdDiscovery) {
        return finishDiscovery.promise;
      }

      return responseFor(request);
    });

    page.showPanels({ files: true, git: false });
    await page.state.discovery.idle();
    await page.status.handle.idle();

    page.showPanels({ files: false, git: false });
    holdDiscovery = true;
    page.recover();
    expect(page.state.discovery.snapshot().valid).toBe(false);
    expect(page.state.found(application.id)).toBe(false);
    expect(page.status.view()).toMatchObject({ valid: false, value: cleanStatus });
    await vi.advanceTimersByTimeAsync(200);

    expect(page.requests.map((request) => request.method)).toEqual([
      "repos.discover",
      "git.status",
    ]);

    page.showPanels(visibility);
    expect(page.state.discovery.snapshot().busy).toBe(true);
    if (visibility.files) {
      page.showPanels({ files: false, git: true });
    }

    await vi.advanceTimersByTimeAsync(200);

    expect(page.requests.map((request) => request.method)).toEqual([
      "repos.discover",
      "git.status",
      "repos.discover",
    ]);

    expect(page.status.view().valid).toBe(false);
    finishDiscovery.resolve(discovered);
    await page.state.discovery.idle();
    await page.status.handle.idle();

    expect(page.requests.map((request) => request.method)).toEqual([
      "repos.discover",
      "git.status",
      "repos.discover",
      "git.status",
    ]);

    expect(page.status.view().valid).toBe(true);
  },
);

test("recovery in a hidden document consumes one pending discovery before file-tree status on foreground", async () => {
  const finishDiscovery = deferred<RepoDiscovery>();
  let holdDiscovery = false;

  const page = serveGitRequests((request) => {
    if (request.method === "repos.discover" && holdDiscovery) {
      return finishDiscovery.promise;
    }

    return responseFor(request);
  });

  page.showPanels({ files: true, git: false });
  await page.state.discovery.idle();
  await page.status.handle.idle();

  page.hide();
  holdDiscovery = true;
  page.recover();
  expect(page.state.discovery.snapshot().valid).toBe(false);
  expect(page.state.found(application.id)).toBe(false);
  expect(page.status.view().valid).toBe(false);
  await vi.advanceTimersByTimeAsync(200);
  expect(page.requests.map((request) => request.method)).toEqual(["repos.discover", "git.status"]);
  page.foreground();
  await vi.advanceTimersByTimeAsync(200);

  expect(page.requests.map((request) => request.method)).toEqual([
    "repos.discover",
    "git.status",
    "repos.discover",
  ]);

  expect(page.state.found(application.id)).toBe(false);
  finishDiscovery.resolve(discovered);
  await page.state.discovery.idle();
  await page.status.handle.idle();

  expect(page.requests.map((request) => request.method)).toEqual([
    "repos.discover",
    "git.status",
    "repos.discover",
    "git.status",
  ]);

  expect(page.status.view().valid).toBe(true);

  page.hide();
  page.foreground();
  await vi.advanceTimersByTimeAsync(0);
  expect(page.requests.filter((request) => request.method === "repos.discover")).toHaveLength(2);
});

test("hidden discovery queues a write refill and explicit refresh without losing validity and merges them on return", async () => {
  const page = serveGitRequests();

  page.showPanels({ files: true, git: false });
  await page.state.discovery.idle();
  await page.status.handle.idle();

  page.showPanels({ files: false, git: false });
  const finishWrite = page.state.discovery.beginWrite();

  await finishWrite();
  await page.state.discovery.refresh();
  await vi.advanceTimersByTimeAsync(200);
  expect(page.requests.map((request) => request.method)).toEqual(["repos.discover", "git.status"]);
  expect(page.state.discovery.snapshot().valid).toBe(true);
  expect(page.state.found(application.id)).toBe(true);
  expect(page.status.view().value).toEqual(cleanStatus);

  page.showPanels({ files: true, git: false });
  expect(page.state.discovery.snapshot().valid).toBe(true);
  await page.state.discovery.idle();
  await page.status.handle.idle();
  await vi.advanceTimersByTimeAsync(0);
  expect(page.requests.filter((request) => request.method === "repos.discover")).toHaveLength(2);
  expect(page.requests.filter((request) => request.method === "git.status")).toHaveLength(2);
  expect(page.state.found(application.id)).toBe(true);
  expect(page.status.view()).toMatchObject({ valid: true, value: cleanStatus });
});
