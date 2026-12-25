import type { BrowserConnectionSnapshot } from "../src/lib/browser-connection";
import { serveRpc, succeed, type RpcRequest } from "./support/rpc-http";
import type { ServerResponse } from "node:http";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { string, type GitStatus, type PathError, type Repo } from "@kiteline/shared/protocol";
import {
  WorkspaceGitState,
  currentDiscoveryConnection,
  type WorkspaceDiscoveryMemory,
  type DiscoveryConnection,
} from "../src/git/use-repos";
import { rpc } from "../src/lib/api";
import { createReadControllerFixture } from "./support/read-controller";
import { deferred } from "./connection-transport";

const target = {
  deviceId: "development-device",
  workspaceId: "application",
  repoId: "application",
};

const repository: Repo = {
  id: target.repoId,
  path: ".",
  rootPath: "/projects/application",
  gitDir: "/projects/application/.git",
  commonDir: "/projects/application/.git",
  linked: false,
  available: true,
};

const library: Repo = {
  ...repository,
  id: "library",
  path: "packages/library",
  rootPath: "/projects/application/packages/library",
  gitDir: "/projects/application/packages/library/.git",
  commonDir: "/projects/application/packages/library/.git",
};

const workspaces: WorkspaceGitState[] = [];

beforeEach(() => vi.stubGlobal("window", new EventTarget()));

afterEach(() => {
  for (const workspace of workspaces.splice(0)) {
    workspace.dispose();
  }

  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function workspaceGit(): { state: WorkspaceGitState; recover(): void } {
  const { controller, recover } = createReadControllerFixture();

  const state = new WorkspaceGitState(target.deviceId, target.workspaceId, {
    controller,
    resourceFor: () => ({}),
  });

  workspaces.push(state);

  return { state, recover };
}

function discover(response: ServerResponse, request: RpcRequest, repos: Repo[]): void {
  succeed(response, request, { repos, complete: true, issues: [] });
}

function statusPage({
  offset,
  paths,
  nextOffset,
  listToken,
  totalCount,
}: {
  offset: number;
  paths: string[];
  nextOffset?: number;
  listToken: string;
  totalCount: number;
}): GitStatus {
  return {
    head: { symbolicRef: "refs/heads/main", oid: "a".repeat(40) },
    branch: "main",
    entries: paths.map((path) => ({
      path,
      types: { head: "file", index: "file", worktree: "file" },
      indexStatus: ".",
      worktreeStatus: "M",
      conflict: false,
    })),
    offset,
    nextOffset,
    totalCount,
    listToken,
    stagedCount: 0,
    hasConflicts: false,
    indexToken: "unchanged-index",
    truncated: false,
  };
}

test("file-tree discovery follows issue pages to completion and retains problems from every page", async () => {
  const { state } = workspaceGit();

  const invalidGitfile: PathError = {
    path: ".",
    error: { code: "io_error", message: "The gitfile references missing metadata" },
  };

  const inaccessibleDirectory: PathError = {
    path: "private",
    error: { code: "permission_denied", message: "The directory cannot be read" },
  };

  const scans: Record<string, unknown>[] = [];
  let continuationPages = 0;

  await serveRpc(
    (request, response) => {
      expect(request.method).toBe("repos.discover");
      scans.push(request.params);
      if (!request.params.scanCursor) {
        succeed(response, request, {
          repos: [],
          issues: [invalidGitfile],
          complete: false,
          scanCursor: "remaining-repositories",
        });
      } else if (continuationPages++ === 0) {
        succeed(response, request, {
          repos: [library],
          issues: [inaccessibleDirectory],
          complete: false,
          scanCursor: "remaining-repositories",
        });
      } else {
        succeed(response, request, { repos: [], issues: [], complete: true });
      }
    },
    async () => {
      state.updateView({ online: true, files: true, git: false });
      await state.discovery.idle();

      expect(scans.map((request) => request.scanCursor)).toEqual([
        undefined,
        "remaining-repositories",
        "remaining-repositories",
      ]);

      expect(state.found(library.id)).toBe(true);

      expect(state.view().scan).toEqual({
        repos: [library],
        issues: [invalidGitfile, inaccessibleDirectory],
        complete: true,
      });
    },
  );
});

test("restarting an expired discovery cursor discards issues from the former scan", async () => {
  const { state } = workspaceGit();
  let initialScan = true;

  await serveRpc(
    (request, response) => {
      if (request.method === "cursors.release") {
        succeed(response, request, {});
      } else if (request.params.scanCursor) {
        response.end(
          JSON.stringify({
            id: request.id,
            outcome: "failed",
            error: { code: "conflict", message: "Repository scan has expired" },
          }),
        );
      } else if (initialScan) {
        initialScan = false;

        succeed(response, request, {
          repos: [repository],
          issues: [
            { path: "private", error: { code: "permission_denied", message: "Access denied" } },
          ],
          complete: false,
          scanCursor: "expired-scan",
        });
      } else {
        discover(response, request, [library]);
      }
    },
    async () => {
      state.updateView({ online: true, files: true, git: false });
      await state.discovery.idle();
      expect(state.view().scan).toEqual({ repos: [library], issues: [], complete: true });
      expect(state.found(repository.id)).toBe(false);
      expect(state.found(library.id)).toBe(true);
    },
  );
});

test.each(["manual refresh", "recovery"] as const)(
  "an issue page's late continuation cannot replace a fresh scan after %s",
  async (replacement) => {
    const { state, recover } = workspaceGit();
    const continuationReceived = deferred<void>();
    const finishContinuation = deferred<void>();
    const lateCursorReleased = deferred<void>();
    let started = false;

    await serveRpc(
      (request, response) => {
        if (request.method === "cursors.release") {
          if (request.params.id === "late-former-scan") {
            lateCursorReleased.resolve();
          }

          succeed(response, request, {});
        } else if (request.params.scanCursor === "former-scan") {
          continuationReceived.resolve();

          void finishContinuation.promise.then(() =>
            succeed(response, request, {
              repos: [repository],
              issues: [],
              complete: false,
              scanCursor: "late-former-scan",
            }),
          );
        } else if (!started) {
          started = true;

          succeed(response, request, {
            repos: [repository],
            issues: [
              { path: "private", error: { code: "permission_denied", message: "Access denied" } },
            ],
            complete: false,
            scanCursor: "former-scan",
          });
        } else {
          discover(response, request, [library]);
        }
      },
      async () => {
        state.updateView({ online: true, files: true, git: false });
        await continuationReceived.promise;
        if (replacement === "recovery") {
          recover();
          expect(state.found(repository.id)).toBe(false);
        } else {
          void state.discovery.refresh();
        }

        await state.discovery.idle();
        expect(state.view().scan).toEqual({ repos: [library], issues: [], complete: true });
        finishContinuation.resolve();
        await lateCursorReleased.promise;
        expect(state.view().scan).toEqual({ repos: [library], issues: [], complete: true });
        expect(state.found(repository.id)).toBe(false);
        expect(state.found(library.id)).toBe(true);
      },
    );
  },
);

test("a failed discovery retains the confirmed repository and its dependent reads", async () => {
  const { state } = workspaceGit();
  let rejectDiscovery = false;
  let branchReads = 0;
  const receivedBranches: string[][] = [];

  await serveRpc(
    (request, response) => {
      if (request.method === "repos.discover") {
        if (rejectDiscovery) {
          response.writeHead(429, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { code: "busy", message: "Device is busy" } }));
        } else {
          discover(response, request, [repository]);
        }

        return;
      }

      expect(request.method).toBe("git.branches");
      branchReads++;

      succeed(response, request, {
        branches: [{ name: "main", oid: "a".repeat(40), current: true }],
      });
    },
    async () => {
      const branches = state.register(repository.id, {
        enabled: true,
        read: ({ signal }) =>
          rpc(
            target.deviceId,
            "git.branches",
            { workspaceId: target.workspaceId, repoId: repository.id },
            signal,
          ),
        receive: (result) => {
          receivedBranches.push(result.branches.map((branch) => branch.name));
        },
      });

      state.updateView({ online: true, files: false, git: true });
      await state.discovery.idle();
      await branches.idle();
      expect(state.found(repository.id)).toBe(true);
      expect(branchReads).toBe(1);

      rejectDiscovery = true;
      await state.discovery.refresh();
      expect(state.view().error).toMatchObject({ code: "busy", category: "response" });
      expect(state.discovery.snapshot().valid).toBe(true);
      expect(state.found(repository.id)).toBe(true);
      expect(state.view().repos).toEqual([{ ...repository, discovered: true }]);
      expect(state.view().defaultRepoId).toBe(repository.id);
      await branches.refresh();
      expect(branches.snapshot().valid).toBe(true);
      expect(branchReads).toBe(2);
      expect(receivedBranches).toEqual([["main"], ["main"]]);
    },
  );
});

test("recovery revokes content validity synchronously and waits for fresh repository discovery", async () => {
  const { state, recover } = workspaceGit();
  const discoveryReceived = deferred<void>();
  const finishDiscovery = deferred<void>();
  let holdDiscovery = false;
  const calls: string[] = [];

  await serveRpc(
    (request, response) => {
      calls.push(request.method);
      if (request.method === "repos.discover") {
        if (!holdDiscovery) {
          discover(response, request, [repository, library]);
        } else if (request.params.scanCursor === "unconfirmed-application") {
          discoveryReceived.resolve();
          void finishDiscovery.promise.then(() => discover(response, request, [repository]));
        } else {
          succeed(response, request, {
            repos: [library],
            complete: false,
            scanCursor: "unconfirmed-application",
            issues: [],
          });
        }

        return;
      }

      expect(request.method).toBe("git.branches");
      succeed(response, request, { branches: [] });
    },
    async () => {
      const branches = state.register(repository.id, {
        enabled: true,
        read: ({ signal }) =>
          rpc(
            target.deviceId,
            "git.branches",
            { workspaceId: target.workspaceId, repoId: repository.id },
            signal,
          ),
      });

      state.updateView({ online: true, files: false, git: true });
      await state.discovery.idle();
      await branches.idle();
      expect(branches.snapshot().valid).toBe(true);

      holdDiscovery = true;
      recover();
      expect(state.found(repository.id)).toBe(false);
      expect(branches.snapshot().valid).toBe(false);
      await discoveryReceived.promise;
      expect(state.found(repository.id)).toBe(false);
      expect(state.found(library.id)).toBe(true);
      expect(branches.snapshot().valid).toBe(false);
      expect(calls).toEqual(["repos.discover", "git.branches", "repos.discover", "repos.discover"]);
      finishDiscovery.resolve();
      await state.discovery.idle();
      await branches.idle();

      expect(calls).toEqual([
        "repos.discover",
        "git.branches",
        "repos.discover",
        "repos.discover",
        "git.branches",
      ]);

      expect(state.found(repository.id)).toBe(true);
      expect(branches.snapshot().valid).toBe(true);
    },
  );
});

test("only a completed new discovery removes an absent repository and disables its content", async () => {
  const { state } = workspaceGit();
  const continuationReceived = deferred<void>();
  const finishContinuation = deferred<void>();
  let removeApplication = false;
  let branchReads = 0;

  await serveRpc(
    (request, response) => {
      if (request.method === "repos.discover") {
        if (!removeApplication) {
          discover(response, request, [repository, library]);
        } else if (request.params.scanCursor) {
          continuationReceived.resolve();
          void finishContinuation.promise.then(() => discover(response, request, [library]));
        } else {
          succeed(response, request, {
            repos: [library],
            complete: false,
            scanCursor: "remaining-repositories",
            issues: [],
          });
        }

        return;
      }

      expect(request.method).toBe("git.branches");
      branchReads++;
      succeed(response, request, { branches: [] });
    },
    async () => {
      const branches = state.register(repository.id, {
        enabled: true,
        read: ({ signal }) =>
          rpc(
            target.deviceId,
            "git.branches",
            { workspaceId: target.workspaceId, repoId: repository.id },
            signal,
          ),
      });

      state.updateView({ online: true, files: false, git: true });
      await state.discovery.idle();
      await branches.idle();
      expect(state.found(repository.id)).toBe(true);

      removeApplication = true;
      const refreshed = state.discovery.refresh();

      await continuationReceived.promise;
      expect(state.found(repository.id)).toBe(true);
      expect(branches.snapshot().valid).toBe(true);
      finishContinuation.resolve();
      await refreshed;
      expect(state.found(repository.id)).toBe(false);
      expect(state.found(library.id)).toBe(true);
      expect(state.view().repos).toEqual([{ ...library, discovered: true }]);
      expect(branches.snapshot().valid).toBe(false);
      await branches.refresh();
      expect(branchReads).toBe(1);
    },
  );
});

test("a repository that disappears and returns keeps its displayed status page in the workspace", async () => {
  const { state } = workspaceGit();

  const firstPage = statusPage({
    offset: 0,
    paths: ["README.md", "package.json"],
    nextOffset: 2,
    listToken: "workspace-change-list",
    totalCount: 4,
  });

  const displayedPage = statusPage({
    offset: 2,
    paths: ["src/app.ts", "src/view.ts"],
    listToken: firstPage.listToken,
    totalCount: firstPage.totalCount,
  });

  let repositories = [repository];
  const statusRequests: RpcRequest[] = [];

  await serveRpc(
    (request, response) => {
      if (request.method === "repos.discover") {
        discover(response, request, repositories);

        return;
      }

      expect(request.method).toBe("git.status");
      statusRequests.push(request);

      succeed(
        response,
        request,
        request.params.offset === displayedPage.offset ? displayedPage : firstPage,
      );
    },
    async () => {
      const visibility = { online: true, files: true, git: false, repoId: repository.id };

      state.updateView(visibility);
      await state.discovery.idle();
      const status = state.status(repository.id);

      await status.handle.idle();
      status.next();
      await status.handle.idle();
      expect(status.view().value).toEqual(displayedPage);

      repositories = [];
      await state.discovery.refresh();
      state.updateView(visibility);
      expect(state.found(repository.id)).toBe(false);
      expect(state.status(repository.id).handle.enabled).toBe(false);

      expect(statusRequests.map((request) => request.params.offset)).toEqual([
        firstPage.offset,
        displayedPage.offset,
      ]);

      repositories = [repository];
      await state.discovery.refresh();
      const returnedStatus = state.status(repository.id);

      await returnedStatus.handle.idle();

      expect(statusRequests.map((request) => request.params.offset)).toEqual([
        firstPage.offset,
        displayedPage.offset,
        displayedPage.offset,
      ]);

      expect(returnedStatus.view().value).toEqual(displayedPage);
    },
  );
});

test("a status pagination conflict rereads the displayed window without combining list versions", async () => {
  const { state } = workspaceGit();
  const requests: Record<string, unknown>[] = [];

  const firstPage = statusPage({
    offset: 0,
    paths: ["README.md", "package.json"],
    nextOffset: 2,
    listToken: "before-file-change",
    totalCount: 6,
  });

  const displayedPage = statusPage({
    offset: 2,
    paths: ["src/app.ts", "src/view.ts"],
    nextOffset: 4,
    listToken: firstPage.listToken,
    totalCount: 6,
  });

  const replacementPage = statusPage({
    offset: displayedPage.offset,
    paths: ["src/app.ts", "src/new-view.ts"],
    nextOffset: 4,
    listToken: "after-file-change",
    totalCount: 5,
  });

  await serveRpc(
    (request, response) => {
      if (request.method === "repos.discover") {
        discover(response, request, [repository]);

        return;
      }

      expect(request.method).toBe("git.status");
      requests.push(request.params);
      if (request.params.offset === displayedPage.nextOffset) {
        response.end(
          JSON.stringify({
            id: request.id,
            outcome: "failed",
            error: { code: "conflict", message: "The change list changed" },
          }),
        );
      } else if (request.params.offset === displayedPage.offset) {
        succeed(
          response,
          request,
          request.params.expectedListToken ? displayedPage : replacementPage,
        );
      } else {
        succeed(response, request, firstPage);
      }
    },
    async () => {
      state.updateView({ online: true, files: false, git: true });
      await state.discovery.idle();
      const status = state.status(repository.id);

      status.updateEnabled({ enabled: true });
      await status.handle.idle();
      status.next();
      await status.handle.idle();
      expect(status.view().value).toEqual(displayedPage);

      status.next();
      await status.handle.idle();

      expect(requests).toEqual([
        { workspaceId: target.workspaceId, repoId: repository.id, offset: 0 },
        {
          workspaceId: target.workspaceId,
          repoId: repository.id,
          offset: 2,
          expectedListToken: firstPage.listToken,
        },
        {
          workspaceId: target.workspaceId,
          repoId: repository.id,
          offset: 4,
          expectedListToken: displayedPage.listToken,
        },
        { workspaceId: target.workspaceId, repoId: repository.id, offset: displayedPage.offset },
      ]);

      expect(status.view().value).toEqual(replacementPage);
      expect(status.view().valid).toBe(true);
      expect(status.view().error).toBeUndefined();
    },
  );
});

test("an offline status target resumes after discovery without reusing its consumed list token", async () => {
  const { state, recover } = workspaceGit();

  const firstPage = statusPage({
    offset: 0,
    paths: ["README.md", "package.json"],
    nextOffset: 2,
    listToken: "before-disconnection",
    totalCount: 4,
  });

  const targetPage = statusPage({
    offset: 2,
    paths: ["src/app.ts", "src/view.ts"],
    listToken: "after-reconnection",
    totalCount: 4,
  });

  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let offline = true;

  await serveRpc(
    (request, response) => {
      calls.push({ method: request.method, params: request.params });
      if (request.method === "repos.discover") {
        discover(response, request, [repository]);

        return;
      }

      expect(request.method).toBe("git.status");
      if (request.params.offset === 0) {
        succeed(response, request, firstPage);
      } else if (offline) {
        response.writeHead(503, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { code: "offline", message: "Device is offline" } }));
      } else {
        succeed(response, request, targetPage);
      }
    },
    async () => {
      state.updateView({ online: true, files: false, git: true });
      await state.discovery.idle();
      const status = state.status(repository.id);

      status.updateEnabled({ enabled: true });
      await status.handle.idle();
      status.next();
      await status.handle.idle();
      expect(status.view().value).toEqual(firstPage);
      expect(status.view().error).toBeUndefined();

      offline = false;
      recover();
      expect(status.view().valid).toBe(false);
      await state.discovery.idle();
      await status.handle.idle();

      expect(calls.map((call) => call.method)).toEqual([
        "repos.discover",
        "git.status",
        "git.status",
        "repos.discover",
        "git.status",
      ]);

      const failedTarget = calls.find(
        (call) => call.params.expectedListToken === firstPage.listToken,
      );

      expect(failedTarget?.params).toMatchObject({
        offset: targetPage.offset,
        expectedListToken: firstPage.listToken,
      });

      expect(calls.at(-1)?.params).toEqual({
        workspaceId: target.workspaceId,
        repoId: repository.id,
        offset: targetPage.offset,
      });

      expect(status.view().value).toEqual(targetPage);
      expect(status.view().valid).toBe(true);
      expect(status.view().error).toBeUndefined();
    },
  );
});

test("ordinary discovery refreshes preserve in-flight branch and status requests", async () => {
  const { state } = workspaceGit();
  const branchesReceived = deferred<void>();
  const statusReceived = deferred<void>();
  const finishContent = deferred<void>();
  const branchSignals: AbortSignal[] = [];
  const statusSignals: AbortSignal[] = [];
  const receivedBranches: string[][] = [];
  const receivedStatuses: GitStatus[] = [];
  const contentRequests: string[] = [];

  const currentStatus = statusPage({
    offset: 0,
    paths: ["src/app.ts", "src/view.ts"],
    listToken: "current-working-tree",
    totalCount: 2,
  });

  let ordinaryRefresh = false;

  await serveRpc(
    (request, response) => {
      if (request.method === "repos.discover") {
        if (ordinaryRefresh && !request.params.scanCursor) {
          succeed(response, request, {
            repos: [],
            complete: false,
            scanCursor: "refresh-completion",
            issues: [],
          });
        } else {
          discover(response, request, [repository]);
        }

        return;
      }

      contentRequests.push(request.method);
      if (request.method === "git.branches") {
        branchesReceived.resolve();

        void finishContent.promise.then(() => {
          succeed(response, request, {
            branches: [{ name: "main", oid: "a".repeat(40), current: true }],
          });
        });
      } else {
        expect(request.method).toBe("git.status");
        statusReceived.resolve();
        void finishContent.promise.then(() => succeed(response, request, currentStatus));
      }
    },
    async () => {
      state.updateView({ online: true, files: false, git: true });
      await state.discovery.idle();
      expect(state.found(repository.id)).toBe(true);

      const branches = state.register(repository.id, {
        enabled: true,
        read: ({ signal }) => {
          branchSignals.push(signal);

          return rpc(
            target.deviceId,
            "git.branches",
            { workspaceId: target.workspaceId, repoId: repository.id },
            signal,
          );
        },
        receive: (result) => {
          receivedBranches.push(result.branches.map((branch) => branch.name));
        },
      });

      const status = state.register(repository.id, {
        enabled: true,
        read: ({ signal }) => {
          statusSignals.push(signal);

          return rpc(
            target.deviceId,
            "git.status",
            { workspaceId: target.workspaceId, repoId: repository.id },
            signal,
          );
        },
        receive: (result) => {
          receivedStatuses.push(result);
        },
      });

      await Promise.all([branchesReceived.promise, statusReceived.promise]);

      ordinaryRefresh = true;
      await state.discovery.refresh();
      expect(state.view().scanComplete).toBe(true);
      expect(state.found(repository.id)).toBe(true);
      expect([...contentRequests].sort()).toEqual(["git.branches", "git.status"]);
      expect(branchSignals.map((signal) => signal.aborted)).toEqual([false]);
      expect(statusSignals.map((signal) => signal.aborted)).toEqual([false]);
      expect(branches.snapshot().busy).toBe(true);
      expect(status.snapshot().busy).toBe(true);

      finishContent.resolve();
      await Promise.all([branches.idle(), status.idle()]);
      expect([...contentRequests].sort()).toEqual(["git.branches", "git.status"]);
      expect(branches.snapshot().valid).toBe(true);
      expect(status.snapshot().valid).toBe(true);
      expect(receivedBranches).toEqual([["main"]]);
      expect(receivedStatuses).toEqual([currentStatus]);
    },
  );
});

test("a repository found on the first discovery page opens content before the remaining scan completes", async () => {
  const { state } = workspaceGit();
  const continuationReceived = deferred<void>();
  const finishContinuation = deferred<void>();
  let branchReads = 0;

  await serveRpc(
    (request, response) => {
      if (request.method === "repos.discover") {
        if (!request.params.scanCursor) {
          succeed(response, request, {
            repos: [repository],
            complete: false,
            scanCursor: "remaining-directories",
            issues: [],
          });
        } else {
          continuationReceived.resolve();
          void finishContinuation.promise.then(() => discover(response, request, [library]));
        }

        return;
      }

      expect(request.method).toBe("git.branches");
      branchReads++;
      succeed(response, request, { branches: [] });
    },
    async () => {
      const branches = state.register(repository.id, {
        enabled: true,
        read: ({ signal }) =>
          rpc(
            target.deviceId,
            "git.branches",
            { workspaceId: target.workspaceId, repoId: repository.id },
            signal,
          ),
      });

      state.updateView({ online: true, files: false, git: true });
      await continuationReceived.promise;
      await branches.idle();
      expect(state.view().scan?.complete).toBe(false);
      expect(state.discovery.snapshot().busy).toBe(true);
      expect(state.found(repository.id)).toBe(true);
      expect(branchReads).toBe(1);
      expect(branches.snapshot().valid).toBe(true);
      finishContinuation.resolve();
      await state.discovery.idle();
      expect(state.view().scan?.complete).toBe(true);
      expect(branchReads).toBe(1);
    },
  );
});

test("a discovery page received after cancellation returns its cursor without publishing repositories", async () => {
  const { state } = workspaceGit();
  const discoveryReceived = deferred<void>();
  const finishDiscovery = deferred<void>();
  const released = deferred<void>();
  const releaseRequests: Record<string, unknown>[] = [];

  await serveRpc(
    (request, response) => {
      if (request.method === "repos.discover") {
        discoveryReceived.resolve();

        void finishDiscovery.promise.then(() =>
          succeed(response, request, {
            repos: [repository],
            complete: false,
            scanCursor: "unpublished-discovery-page",
            issues: [],
          }),
        );

        return;
      }

      expect(request.method).toBe("cursors.release");
      releaseRequests.push(request.params);
      succeed(response, request, {});
      released.resolve();
    },
    async () => {
      state.updateView({ online: true, files: false, git: true });
      await discoveryReceived.promise;
      state.discovery.cancel();
      finishDiscovery.resolve();
      await released.promise;
      expect(releaseRequests).toEqual([{ kind: "repo", id: "unpublished-discovery-page" }]);
      expect(state.view().repos).toEqual([]);
      expect(state.discovery.snapshot().valid).toBe(false);
    },
  );
});

test.each([
  "same connection",
  "events reconnected",
  "device reconnected",
  "offline",
  "Git visible",
] as const)(
  "returning to a workspace reuses completed discovery only for %s",
  async (condition) => {
    const memory: WorkspaceDiscoveryMemory = {};

    let connection: DiscoveryConnection | undefined = {
      generation: 0,
      deviceLastSeenAt: "2026-12-16T08:00:00Z",
      eventsStatus: "connected",
      deviceOnline: true,
    };

    let scans = 0;

    await serveRpc(
      (request, response) => {
        expect(request.method).toBe("repos.discover");
        scans++;
        discover(response, request, [repository]);
      },
      async () => {
        const { controller } = createReadControllerFixture();
        const retention = { memory, connection: () => connection };

        const original = new WorkspaceGitState(target.deviceId, target.workspaceId, {
          controller,
          retention,
          resourceFor: () => ({}),
        });

        original.updateView({ online: true, files: true, git: false });
        await original.discovery.idle();
        original.dispose();
        if (condition === "events reconnected") {
          connection = { ...connection!, generation: 1 };
        }

        if (condition === "device reconnected") {
          connection = { ...connection!, deviceLastSeenAt: "2026-12-16T08:01:00Z" };
        }

        if (condition === "offline") {
          connection = undefined;
        }

        const returned = new WorkspaceGitState(target.deviceId, target.workspaceId, {
          controller,
          retention,
          resourceFor: () => ({}),
        });

        workspaces.push(returned);
        returned.updateView({ online: true, files: true, git: condition === "Git visible" });
        await returned.discovery.idle();
        expect(scans).toBe(condition === "same connection" ? 1 : 2);
        expect(returned.found(repository.id)).toBe(true);
        expect(returned.view().scanComplete).toBe(true);
      },
    );
  },
);

test("an unfinished newer round preserves the last complete discovery for a return to files", async () => {
  const memory: WorkspaceDiscoveryMemory = {};
  const released = deferred<RpcRequest>();

  const connection: DiscoveryConnection = {
    generation: 0,
    deviceLastSeenAt: null,
    eventsStatus: "connected",
    deviceOnline: true,
  };

  const issues: PathError[] = [
    { path: "private", error: { code: "permission_denied", message: "Access denied" } },
  ];

  let scans = 0;

  await serveRpc(
    (request, response) => {
      if (request.method === "cursors.release") {
        released.resolve(request);
        succeed(response, request, {});

        return;
      }

      expect(request.method).toBe("repos.discover");
      scans++;
      if (scans === 1) {
        succeed(response, request, { repos: [repository], complete: true, issues });

        return;
      }

      succeed(response, request, {
        repos: [repository],
        complete: false,
        issues: [],
        scanCursor: "unfinished-later-round",
      });
    },
    async () => {
      const { controller } = createReadControllerFixture();
      const retention = { memory, connection: () => connection };

      const original = new WorkspaceGitState(target.deviceId, target.workspaceId, {
        controller,
        retention,
        resourceFor: () => ({}),
      });

      original.updateView({ online: true, files: true, git: false });
      await original.discovery.idle();
      await original.discovery.refresh();
      expect(original.view().scan?.complete).toBe(false);
      original.dispose();

      expect((await released.promise).params).toEqual({
        kind: "repo",
        id: "unfinished-later-round",
      });

      const returned = new WorkspaceGitState(target.deviceId, target.workspaceId, {
        controller,
        retention,
        resourceFor: () => ({}),
      });

      workspaces.push(returned);
      returned.updateView({ online: true, files: true, git: false });
      await returned.discovery.idle();
      expect(scans).toBe(2);
      expect(returned.view().scan).toEqual({ repos: [repository], complete: true, issues });
      expect(returned.found(repository.id)).toBe(true);
    },
  );
});

test("returning to retained discovery preserves repository order, default selection and its markers", async () => {
  const memory: WorkspaceDiscoveryMemory = {};

  const connection: DiscoveryConnection = {
    generation: 0,
    deviceLastSeenAt: null,
    eventsStatus: "connected",
    deviceOnline: true,
  };

  const alpha: Repo = { ...library, id: "alpha", path: "alpha" };
  const zeta: Repo = { ...library, id: "zeta", path: "zeta" };
  let scans = 0;
  const statusRepositories: string[] = [];

  await serveRpc(
    (request, response) => {
      if (request.method === "repos.discover") {
        scans++;
        discover(response, request, [zeta, alpha]);

        return;
      }

      expect(request.method).toBe("git.status");
      const repoId = string(request.params.repoId);

      statusRepositories.push(repoId);

      succeed(
        response,
        request,
        statusPage({
          offset: 0,
          paths: [`${repoId}.txt`],
          listToken: "selected-repository-status",
          totalCount: 1,
        }),
      );
    },
    async () => {
      const { controller } = createReadControllerFixture();
      const retention = { memory, connection: () => connection };

      const enterWorkspace = async (): Promise<{
        order: string[];
        selected: string;
        markers?: (string | undefined)[];
      }> => {
        const state = new WorkspaceGitState(target.deviceId, target.workspaceId, {
          controller,
          retention,
          resourceFor: () => ({}),
        });

        workspaces.push(state);
        state.updateView({ online: true, files: true, git: false });
        await state.discovery.idle();
        const view = state.view();
        const repoId = view.defaultRepoId;

        if (!repoId) {
          throw new Error("Expected a default repository");
        }

        state.updateView({
          online: true,
          repoId,
          files: true,
          git: false,
        });

        const status = state.status(repoId);

        await status.handle.idle();

        const result = {
          order: view.repos.map((repo) => repo.id),
          selected: repoId,
          markers: status.markers()?.entries.map((entry) => entry.path),
        };

        state.dispose();

        return result;
      };

      const first = await enterWorkspace();
      const returned = await enterWorkspace();

      expect(first).toEqual({
        order: [alpha.id, zeta.id],
        selected: alpha.id,
        markers: ["alpha.txt"],
      });

      expect(returned).toEqual(first);
      expect(scans).toBe(1);
      expect(statusRepositories).toEqual([alpha.id, alpha.id]);
    },
  );
});

test.each([
  { window: "before the first successful events connection", generation: 0, reuse: true },
  {
    window: "while a previously connected events socket is disconnected",
    generation: 1,
    reuse: false,
  },
])(
  "HTTP discovery completed $window has the correct retention boundary",
  async ({ generation, reuse }) => {
    const memory: WorkspaceDiscoveryMemory = {};

    let snapshot: BrowserConnectionSnapshot = {
      status: "disconnected",
      connectionGeneration: generation,
      devices: [{ id: target.deviceId, name: "Device", status: "online", lastSeenAt: null }],
    };

    let scans = 0;

    await serveRpc(
      (request, response) => {
        scans++;
        discover(response, request, [repository]);
      },
      async () => {
        const { controller } = createReadControllerFixture();

        const retention = {
          memory,
          connection: () => currentDiscoveryConnection(target.deviceId, snapshot),
        };

        const original = new WorkspaceGitState(target.deviceId, target.workspaceId, {
          controller,
          retention,
          resourceFor: () => ({}),
        });

        original.updateView({ online: true, files: true, git: false });
        await original.discovery.idle();
        expect(memory.discovery !== undefined).toBe(reuse);
        original.dispose();
        snapshot = { ...snapshot, status: "connected" };

        const returned = new WorkspaceGitState(target.deviceId, target.workspaceId, {
          controller,
          retention,
          resourceFor: () => ({}),
        });

        workspaces.push(returned);
        returned.updateView({ online: true, files: true, git: false });
        await returned.discovery.idle();
        expect(scans).toBe(reuse ? 1 : 2);
        expect(returned.found(repository.id)).toBe(true);
      },
    );
  },
);

test.each(["first scan", "events reconnected", "device reconnected"] as const)(
  "returning after an unfinished %s starts without a cursor and waits to confirm status",
  async (condition) => {
    const memory: WorkspaceDiscoveryMemory = {};

    let connection: DiscoveryConnection = {
      generation: 0,
      deviceLastSeenAt: "2026-12-16T08:00:00Z",
      eventsStatus: "connected",
      deviceOnline: true,
    };

    const partialContinuation = deferred<void>();
    const returnedFirstPage = deferred<{ request: RpcRequest; response: ServerResponse }>();
    let returning = false;
    let originalComplete = false;
    const returnedRequests: RpcRequest[] = [];

    await serveRpc(
      (request, response) => {
        if (request.method === "cursors.release") {
          succeed(response, request, {});

          return;
        }

        if (returning) {
          returnedRequests.push(request);
          if (request.method === "repos.discover") {
            returnedFirstPage.resolve({ request, response });
          } else {
            succeed(response, request, { confirmed: true });
          }

          return;
        }

        expect(request.method).toBe("repos.discover");
        if (condition !== "first scan" && !originalComplete) {
          originalComplete = true;
          discover(response, request, [repository]);

          return;
        }

        if (request.params.scanCursor) {
          partialContinuation.resolve();

          return;
        }

        succeed(response, request, {
          repos: [],
          complete: false,
          issues: [],
          scanCursor: "unfinished-before-leaving",
        });
      },
      async () => {
        const { controller, recover } = createReadControllerFixture();
        const retention = { memory, connection: () => connection };

        const original = new WorkspaceGitState(target.deviceId, target.workspaceId, {
          controller,
          retention,
          resourceFor: () => ({}),
        });

        workspaces.push(original);
        original.updateView({ online: true, files: true, git: false });
        if (condition !== "first scan") {
          await original.discovery.idle();
          expect(memory.discovery?.result.complete).toBe(true);
          if (condition === "events reconnected") {
            connection = { ...connection, generation: 2 };
            recover();
          } else {
            original.updateView({ online: false, files: true, git: false });
            connection = { ...connection, deviceLastSeenAt: "2026-12-16T08:01:00Z" };
            original.updateView({ online: true, files: true, git: false });
          }
        }

        await partialContinuation.promise;
        original.dispose();
        returning = true;

        const returned = new WorkspaceGitState(target.deviceId, target.workspaceId, {
          controller,
          retention,
          resourceFor: () => ({}),
        });

        workspaces.push(returned);

        const status = returned.register(repository.id, {
          enabled: true,
          read: ({ signal }) =>
            rpc(
              target.deviceId,
              "git.status",
              {
                workspaceId: target.workspaceId,
                repoId: repository.id,
              },
              signal,
            ),
        });

        returned.updateView({ online: true, files: true, git: false });
        const firstPage = await returnedFirstPage.promise;

        expect(returnedRequests.map((request) => request.method)).toEqual(["repos.discover"]);
        expect(firstPage.request.params).not.toHaveProperty("scanCursor");
        expect(returned.found(repository.id)).toBe(false);
        discover(firstPage.response, firstPage.request, [repository]);
        await returned.discovery.idle();
        await status.idle();

        expect(returnedRequests.map((request) => request.method)).toEqual([
          "repos.discover",
          "git.status",
        ]);
      },
    );
  },
);
