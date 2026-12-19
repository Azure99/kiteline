import { serveRpc, succeed, type RpcRequest } from "./support/rpc-http";
import type { ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { asError, type GitComparison, type Repo } from "@kiteline/shared/protocol";
import { compare } from "../../agent/src/git/compare";
import { gitRepoFixture, isolateGitEnvironment } from "../../agent/test/support/git";
import { GitComparisonState, type ComparisonSelection } from "../src/git/use-comparison";
import { WorkspaceGitState } from "../src/git/use-repos";
import { ReadController, type ReadHandle } from "../src/lib/read-controller";
import { deferred } from "./connection-transport";

const deviceId = "development-device";
const workspaceId = "application";

const repository: Repo = {
  id: "application",
  path: ".",
  rootPath: "/projects/application",
  gitDir: "/projects/application/.git",
  commonDir: "/projects/application/.git",
  linked: false,
  available: true,
};

const mainBase = { ref: "refs/remotes/origin/main", name: "origin/main" };
const releaseBase = { ref: "refs/heads/release", name: "release" };

const initialComparison: GitComparison = {
  bases: [mainBase, releaseBase],
  basesTruncated: false,
  defaultBaseRef: mainBase.ref,
  baseRef: mainBase.ref,
  mergeBaseOid: "a".repeat(40),
  files: [
    { path: "src/app.ts", status: "M" },
    { path: "src/renamed.ts", oldPath: "src/old.ts", status: "R" },
  ],
  listToken: "application-first-version",
  nextOffset: 2,
};

const cleanups: (() => void)[] = [];
const temporaryDirectories: string[] = [];

beforeEach(() => vi.stubGlobal("window", new EventTarget()));

afterEach(async (): Promise<void> => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }

  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

interface ComparisonHost {
  workspace: WorkspaceGitState;
  comparison: GitComparisonState;
  reader: ReadHandle;
  selection: ComparisonSelection;
  enable(value: boolean): void;
  chooseBase(baseRef: string): void;
  recover(): void;
  foreground(): void;
}

function comparisonHost(selection: ComparisonSelection = {}): ComparisonHost {
  const events = new EventTarget();

  const controller = new ReadController({
    visible: () => true,
    subscribe(recovered, foreground) {
      events.addEventListener("recovered", recovered);
      events.addEventListener("foreground", foreground);

      return () => {
        events.removeEventListener("recovered", recovered);
        events.removeEventListener("foreground", foreground);
      };
    },
  });

  const workspace = new WorkspaceGitState(deviceId, workspaceId, {
    controller,
    resourceFor: () => ({}),
  });

  const comparison = new GitComparisonState(deviceId, workspaceId, repository.id, {}, selection);
  const reader = workspace.register(repository.id, comparison.options({ enabled: false }));
  const detach = comparison.attachReader(reader);

  cleanups.push(() => {
    detach();
    workspace.dispose();
  });

  let visible = false;

  return {
    workspace,
    comparison,
    reader,
    selection,
    enable(value: boolean): void {
      visible = value;
      workspace.update(reader, repository.id, comparison.options({ enabled: visible }));
    },
    chooseBase(baseRef: string): void {
      comparison.chooseBase(baseRef);
      workspace.update(reader, repository.id, comparison.options({ enabled: visible }));
    },
    recover(): void {
      events.dispatchEvent(new Event("recovered"));
    },
    foreground(): void {
      events.dispatchEvent(new Event("foreground"));
    },
  };
}

async function serveComparison(
  handle: (request: RpcRequest, response: ServerResponse) => void,
  run: () => Promise<void>,
): Promise<void> {
  await serveRpc((request, response) => {
    if (request.method === "repos.discover") {
      succeed(response, request, { repos: [repository], complete: true, issues: [] });

      return;
    }

    handle(request, response);
  }, run);
}

async function discoverWorkspace(host: ReturnType<typeof comparisonHost>): Promise<void> {
  host.workspace.updateView({ online: true, files: false, git: true });
  await host.workspace.discovery.idle();
}

test("comparison waits until visible and retains full reference identities and display names", async () => {
  const host = comparisonHost();
  const requests: Record<string, unknown>[] = [];

  await serveComparison(
    (request, response) => {
      expect(request.method).toBe("git.compare");
      requests.push(request.params);
      succeed(response, request, initialComparison);
    },
    async () => {
      await discoverWorkspace(host);
      expect(requests).toEqual([]);
      host.enable(true);
      await host.reader.idle();
      expect(requests).toEqual([{ workspaceId, repoId: repository.id, offset: 0 }]);
      expect(host.comparison.view().bases).toEqual([mainBase, releaseBase]);
      expect(host.comparison.view().defaultBaseRef).toBe(mainBase.ref);
      expect(host.comparison.view().selectedBaseRef).toBe(mainBase.ref);
      expect(host.comparison.view().value).toEqual(initialComparison);
      host.enable(false);
      await host.comparison.refresh();
      expect(requests).toHaveLength(1);
    },
  );
});

test("choosing a base clears the old window immediately and ignores the previous request", async () => {
  const host = comparisonHost();
  const oldReadReceived = deferred<void>();
  const finishOldRead = deferred<void>();
  const releaseReceived = deferred<void>();
  const finishRelease = deferred<void>();

  const releaseComparison = {
    ...initialComparison,
    baseRef: releaseBase.ref,
    files: [{ path: "release.md", status: "A" }],
    nextOffset: undefined,
  };

  let holdOldRead = false;

  await serveComparison(
    (request, response) => {
      if (request.params.baseRef === releaseBase.ref) {
        releaseReceived.resolve();
        void finishRelease.promise.then(() => succeed(response, request, releaseComparison));
      } else if (holdOldRead) {
        oldReadReceived.resolve();
        void finishOldRead.promise.then(() => succeed(response, request, initialComparison));
      } else {
        succeed(response, request, initialComparison);
      }
    },
    async () => {
      await discoverWorkspace(host);
      host.enable(true);
      await host.reader.idle();
      holdOldRead = true;
      const oldRead = host.comparison.refresh();

      await oldReadReceived.promise;
      host.chooseBase(releaseBase.ref);
      expect(host.selection.baseRef).toBe(releaseBase.ref);
      expect(host.comparison.view().value).toBeUndefined();
      expect(host.comparison.view().bases).toEqual(initialComparison.bases);
      expect(host.reader.snapshot().error).toBeUndefined();
      await releaseReceived.promise;
      finishRelease.resolve();
      await host.reader.idle();
      finishOldRead.resolve();
      await oldRead;
      expect(host.comparison.view().value).toEqual(releaseComparison);
    },
  );
});

test("a saved explicit base is requested by its full ref and a missing merge base stays explicit", async () => {
  const host = comparisonHost({ baseRef: releaseBase.ref });

  const noMergeComparison: GitComparison = {
    bases: initialComparison.bases,
    basesTruncated: false,
    baseRef: releaseBase.ref,
    files: [],
  };

  await serveComparison(
    (request, response) => {
      expect(request.params.baseRef).toBe(releaseBase.ref);
      succeed(response, request, noMergeComparison);
    },
    async () => {
      await discoverWorkspace(host);
      host.enable(true);
      await host.reader.idle();
      expect(host.comparison.view().value).toEqual(noMergeComparison);
    },
  );
});

test("a missing default leaves the returned base choices available without inventing a selected base", async () => {
  const host = comparisonHost();

  const noDefaultComparison: GitComparison = {
    bases: [releaseBase],
    basesTruncated: false,
    files: [],
  };

  await serveComparison(
    (request, response) => {
      expect(request.params.baseRef).toBeUndefined();
      succeed(response, request, noDefaultComparison);
    },
    async () => {
      await discoverWorkspace(host);
      host.enable(true);
      await host.reader.idle();
      expect(host.comparison.view().value).toEqual(noDefaultComparison);
      expect(host.comparison.view().bases).toEqual([releaseBase]);
      expect(host.comparison.view().selectedBaseRef).toBeUndefined();
    },
  );
});

test.each(["deleted", "checked out"] as const)(
  "a remembered base that was %s restores real branch choices without changing the choice or hiding its error",
  async (change) => {
    temporaryDirectories.push(await isolateGitEnvironment());
    const root = await mkdtemp(join(tmpdir(), "kiteline-comparison-base-"));

    temporaryDirectories.push(root);
    const git = await gitRepoFixture(root);

    await git("commit", "--allow-empty", "-m", "initial");
    await git("branch", "release");
    await git("switch", "-c", "feature");

    const actualRepository: Repo = {
      ...repository,
      rootPath: root,
      gitDir: join(root, ".git"),
      commonDir: join(root, ".git"),
    };

    const selected = await compare({
      repo: actualRepository,
      baseRef: releaseBase.ref,
      offset: 0,
      signal: new AbortController().signal,
    });

    expect(selected.baseRef).toBe(releaseBase.ref);
    if (change === "deleted") {
      await git("branch", "-D", "release");
    } else {
      await git("switch", "release");
    }

    const host = comparisonHost({ baseRef: releaseBase.ref });
    const requests: Record<string, unknown>[] = [];

    await serveComparison(
      (request, response) => {
        requests.push(request.params);

        const baseRef =
          typeof request.params.baseRef === "string" ? request.params.baseRef : undefined;

        void compare({
          repo: actualRepository,
          baseRef,
          offset: 0,
          signal: new AbortController().signal,
        }).then(
          (result) => succeed(response, request, result),
          (error: unknown) =>
            response.end(
              JSON.stringify({ id: request.id, outcome: "failed", error: asError(error) }),
            ),
        );
      },
      async () => {
        await discoverWorkspace(host);
        host.enable(true);
        await host.reader.idle();
        expect(host.reader.snapshot().error).toMatchObject({ code: "invalid_argument" });
        expect(host.comparison.view().value).toBeUndefined();
        expect(host.selection.baseRef).toBe(releaseBase.ref);
        const expectedBases = [{ ref: "refs/heads/main", name: "main" }];

        if (change === "checked out") {
          expectedBases.unshift({ ref: "refs/heads/feature", name: "feature" });
        }

        expect(host.comparison.view().bases).toEqual(expectedBases);
        host.chooseBase("refs/heads/main");
        await host.reader.idle();
        expect(host.reader.snapshot().error).toBeUndefined();
        expect(host.comparison.view().value?.baseRef).toBe("refs/heads/main");

        expect(requests.map((request) => request.baseRef)).toEqual([
          releaseBase.ref,
          undefined,
          "refs/heads/main",
        ]);
      },
    );
  },
);

test("late branch choices for a rejected base cannot overwrite a newly selected comparison", async () => {
  const host = comparisonHost({ baseRef: releaseBase.ref });
  const candidatesReceived = deferred<void>();
  const finishCandidates = deferred<void>();
  const candidatesDelivered = deferred<void>();

  await serveComparison(
    (request, response) => {
      if (request.params.baseRef === releaseBase.ref) {
        response.end(
          JSON.stringify({
            id: request.id,
            outcome: "failed",
            error: { code: "invalid_argument", message: "Select an available comparison branch" },
          }),
        );
      } else if (!request.params.baseRef) {
        candidatesReceived.resolve();

        void finishCandidates.promise.then(() => {
          succeed(response, request, {
            bases: [{ ref: "refs/heads/former", name: "former" }],
            basesTruncated: true,
            files: [],
          });

          candidatesDelivered.resolve();
        });
      } else {
        succeed(response, request, initialComparison);
      }
    },
    async () => {
      await discoverWorkspace(host);
      host.enable(true);
      await candidatesReceived.promise;
      host.chooseBase(mainBase.ref);
      await host.reader.idle();
      finishCandidates.resolve();
      await candidatesDelivered.promise;
      await setImmediate();
      expect(host.comparison.view().bases).toEqual(initialComparison.bases);
      expect(host.comparison.view().value).toEqual(initialComparison);
      expect(host.selection.baseRef).toBe(mainBase.ref);
    },
  );
});

test("More appends matching pages including tracked and untracked files at the same path, while refresh replaces the window", async () => {
  const host = comparisonHost();
  const requests: Record<string, unknown>[] = [];

  const continuation: GitComparison = {
    ...initialComparison,
    files: [
      { path: "src/replaced.ts", status: "D" },
      { path: "src/replaced.ts", status: "?" },
    ],
    nextOffset: undefined,
  };

  await serveComparison(
    (request, response) => {
      requests.push(request.params);
      succeed(response, request, request.params.offset === 2 ? continuation : initialComparison);
    },
    async () => {
      await discoverWorkspace(host);
      host.enable(true);
      await host.reader.idle();
      await host.comparison.loadMore();

      expect(host.comparison.view().value?.files).toEqual([
        ...initialComparison.files,
        ...continuation.files,
      ]);

      expect(requests.at(-1)).toEqual({
        workspaceId,
        repoId: repository.id,
        baseRef: mainBase.ref,
        offset: 2,
        expectedListToken: initialComparison.listToken,
      });

      await host.comparison.refresh();
      expect(host.comparison.view().value).toEqual(initialComparison);
      expect(requests.at(-1)).toEqual({ workspaceId, repoId: repository.id, offset: 0 });
    },
  );
});

test("a More conflict clears the old window before reloading the first page without splicing versions", async () => {
  const host = comparisonHost();
  const replacementReceived = deferred<void>();
  const finishReplacement = deferred<void>();
  const requests: Record<string, unknown>[] = [];

  const replacement: GitComparison = {
    ...initialComparison,
    files: [{ path: "src/new.ts", status: "A" }],
    listToken: "application-new-version",
    nextOffset: undefined,
  };

  let changed = false;

  await serveComparison(
    (request, response) => {
      requests.push(request.params);
      if (request.params.offset === 2) {
        changed = true;

        response.end(
          JSON.stringify({
            id: request.id,
            outcome: "failed",
            error: { code: "conflict", message: "Comparison files changed" },
          }),
        );
      } else if (changed) {
        replacementReceived.resolve();
        void finishReplacement.promise.then(() => succeed(response, request, replacement));
      } else {
        succeed(response, request, initialComparison);
      }
    },
    async () => {
      await discoverWorkspace(host);
      host.enable(true);
      await host.reader.idle();
      const more = host.comparison.loadMore();

      await replacementReceived.promise;
      expect(host.comparison.view().value).toBeUndefined();
      finishReplacement.resolve();
      await more;
      expect(host.comparison.view().value).toEqual(replacement);
      expect(requests.map((request) => request.offset)).toEqual([0, 2, 0]);
      expect(requests.at(-1)?.expectedListToken).toBeUndefined();
    },
  );
});

test("response and connection refresh failures retain the old comparison, and choosing another base clears the error", async () => {
  const host = comparisonHost();
  let failure: "response" | "connection" | undefined;

  await serveComparison(
    (request, response) => {
      if (failure === "response") {
        response.end(
          JSON.stringify({
            id: request.id,
            outcome: "failed",
            error: { code: "io_error", message: "The worktree could not be read" },
          }),
        );
      } else if (failure === "connection") {
        response.destroy();
      } else {
        succeed(response, request, initialComparison);
      }
    },
    async () => {
      await discoverWorkspace(host);
      host.enable(true);
      await host.reader.idle();
      failure = "response";
      await host.comparison.refresh();
      expect(host.comparison.view().value).toEqual(initialComparison);
      expect(host.reader.snapshot().error).toMatchObject({ code: "io_error" });
      failure = "connection";
      await host.comparison.refresh();
      expect(host.comparison.view().value).toEqual(initialComparison);
      expect(host.reader.snapshot().error).toMatchObject({ code: "io_error" });
      failure = undefined;
      host.chooseBase(releaseBase.ref);
      expect(host.reader.snapshot().error).toBeUndefined();
      expect(host.comparison.view().value).toBeUndefined();
      await host.reader.idle();
    },
  );
});

test("an offline More target is rebuilt after recovery as one consistent comparison window", async () => {
  const host = comparisonHost();
  const requests: Record<string, unknown>[] = [];

  const continuation: GitComparison = {
    ...initialComparison,
    files: [{ path: "src/service.ts", status: "M" }],
    nextOffset: undefined,
  };

  let offline = true;

  await serveComparison(
    (request, response) => {
      requests.push(request.params);
      if (request.params.offset === 2 && offline) {
        response.writeHead(503, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { code: "offline", message: "Device is offline" } }));
      } else {
        succeed(response, request, request.params.offset === 2 ? continuation : initialComparison);
      }
    },
    async () => {
      await discoverWorkspace(host);
      host.enable(true);
      await host.reader.idle();
      await host.comparison.loadMore();
      expect(host.comparison.view().value).toEqual(initialComparison);
      expect(host.reader.snapshot().error).toBeUndefined();
      offline = false;
      host.recover();
      await host.workspace.discovery.idle();
      await host.reader.idle();
      expect(requests.map((request) => request.offset)).toEqual([0, 2, 0, 2]);
      expect(requests.at(-1)?.expectedListToken).toBe(initialComparison.listToken);

      expect(host.comparison.view().value?.files).toEqual([
        ...initialComparison.files,
        ...continuation.files,
      ]);

      expect(host.reader.snapshot().valid).toBe(true);
    },
  );
});
