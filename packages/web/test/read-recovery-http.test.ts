import { serveHttp } from "./support/rpc-http";
import { createServer, type RequestListener, type ServerResponse } from "node:http";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import { api, openChannel, request, rpc } from "../src/lib/api";
import { readController, type ReadOptions } from "../src/lib/read-controller";
import { openTerminalChannel } from "../src/terminal/connection";
import { DraftStore, isDirty } from "../src/files/drafts";
import { diskText } from "./disk-text";
import { record, string, optionalString } from "@kiteline/shared/protocol";
import { createDirectoryPages } from "../src/files/directory-pages";
import { createDirectoryAgent } from "./directory-agent";
import { watchWorkspaceChanges } from "../src/lib/workspace-refresh";
import { deferred } from "./connection-transport";
import { deviceFilesResource } from "../src/files/read-resource";
import { readContent } from "../src/files/content";
import { WorkspaceGitState } from "../src/git/use-repos";
import type { Repo } from "@kiteline/shared/protocol";

afterEach(() => {
  vi.unstubAllGlobals();
});

async function serve(
  handle: RequestListener,
  run: (events: EventTarget, headers: Promise<void>) => Promise<void>,
): Promise<void> {
  const events = new EventTarget();

  vi.stubGlobal("window", events);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
  let received!: () => void;

  const headers = new Promise<void>((resolve) => {
    received = resolve;
  });

  await serveHttp(createServer(handle), () => run(events, headers), received);
}

test("an enabled search replaces its old HTTP request after recovery", async () => {
  let received!: () => void;

  const incoming = new Promise<void>((resolve) => {
    received = resolve;
  });

  let finishOld: (() => void) | undefined;
  let requests = 0;
  const values: unknown[] = [];

  await serve(
    (request, response) => {
      request.resume();

      request.on("end", () => {
        requests++;

        const reply = (path: string): string =>
          JSON.stringify({
            id: "reply",
            outcome: "succeeded",
            result: { matches: [{ path }], truncated: false },
          });

        if (requests === 1) {
          finishOld = () => response.writeHead(200).end(reply("old.txt"));
          received();
        } else {
          response.writeHead(200).end(reply("current.txt"));
        }
      });
    },
    async (events) => {
      const reader = readController.register({
        enabled: true,
        read: ({ signal }) =>
          rpc(
            "device",
            "files.search",
            {
              workspaceId: "workspace",
              mode: "name",
              query: "existing",
              includeIgnored: false,
            },
            signal,
          ),
        receive: (value) => {
          values.push(value);
        },
      });

      try {
        await incoming;
        events.dispatchEvent(new Event("kiteline:connected"));

        await vi.waitFor(() =>
          expect(values).toEqual([{ matches: [{ path: "current.txt" }], truncated: false }]),
        );

        finishOld?.();
        finishOld = undefined;
        await setImmediate();
        expect(values).toHaveLength(1);
        expect(requests).toBe(2);
      } finally {
        finishOld?.();
        reader.detach();
      }
    },
  );
});

test("foreground Git discovery retains the confirmed repository while content refreshes", async () => {
  let received!: () => void;

  const incoming = new Promise<void>((resolve) => {
    received = resolve;
  });

  let finishDiscovery: (() => void) | undefined;
  let discoveries = 0;
  const calls: string[] = [];
  const values: string[] = [];

  const repository: Repo = {
    id: "repository",
    path: ".",
    rootPath: "/project",
    gitDir: "/project/.git",
    commonDir: "/project/.git",
    linked: false,
    available: true,
  };

  await serve(
    (request, response) => {
      let body = "";

      request.setEncoding("utf8");

      request.on("data", (chunk: string) => {
        body += chunk;
      });

      request.on("end", () => {
        if (request.method === "POST") {
          const input = record(JSON.parse(body));

          expect(input.method).toBe("repos.discover");
          calls.push("discovery");

          const reply = (): void =>
            sendRpcResult(response, string(input.id), {
              repos: [repository],
              issues: [],
              complete: true,
            });

          if (++discoveries !== 2) {
            reply();

            return;
          }

          finishDiscovery = reply;
          received();

          return;
        }

        expect(new URL(request.url!, "http://local").pathname).toBe("/content");
        calls.push("content");
        response.writeHead(200).end(JSON.stringify({ value: "/content" }));
      });
    },
    async () => {
      const workspace = new WorkspaceGitState("device", "workspace", { resourceFor: () => ({}) });

      const content = workspace.register(repository.id, {
        enabled: true,
        read: ({ signal }) => api<{ value: string }>("/content", { signal }),
        receive: ({ value }) => {
          values.push(value);
        },
      });

      try {
        workspace.updateView({ online: true, files: false, git: true });
        await workspace.discovery.idle();
        await content.idle();
        expect(values).toEqual(["/content"]);
        calls.length = 0;
        Object.assign(document, { hidden: true });
        document.dispatchEvent(new Event("visibilitychange"));
        Object.assign(document, { hidden: false });
        document.dispatchEvent(new Event("visibilitychange"));
        await incoming;
        await content.idle();
        expect(workspace.found(repository.id)).toBe(true);
        expect(calls).toHaveLength(2);
        expect(calls).toEqual(expect.arrayContaining(["discovery", "content"]));
        expect(values).toEqual(["/content", "/content"]);
        finishDiscovery!();
        finishDiscovery = undefined;
        await workspace.discovery.idle();
        await content.idle();
        expect(calls).toHaveLength(2);
        expect(calls).toEqual(expect.arrayContaining(["discovery", "content"]));
        expect(values).toEqual(["/content", "/content"]);
      } finally {
        finishDiscovery?.();
        content.detach();
        workspace.dispose();
      }
    },
  );
});

test("HTTP refreshes start during a write and its completion rereads the resource once", async () => {
  let requests = 0;

  await serve(
    (request, response) => {
      request.resume();

      request.on("end", () => {
        requests++;
        if (requests === 2) {
          response.destroy();

          return;
        }

        response.writeHead(200).end(
          JSON.stringify({
            id: "discovery",
            outcome: "succeeded",
            result: { repos: [], issues: [], complete: true },
          }),
        );
      });
    },
    async () => {
      const reader = readController.register({
        enabled: true,
        read: ({ signal }) => rpc("device", "repos.discover", { workspaceId: "workspace" }, signal),
        receive: () => undefined,
      });

      try {
        await reader.idle();
        const finish = reader.beginWrite();

        await reader.refresh();
        expect(requests).toBe(2);
        expect(reader.snapshot().error).toBeUndefined();
        await finish();
        expect(requests).toBe(3);
        expect(reader.snapshot().error).toBeUndefined();
      } finally {
        reader.detach();
      }
    },
  );
});

test("workspace changes let the original HTTP content read finish and coalesce its refill", async () => {
  let received!: () => void;

  const incoming = new Promise<void>((resolve) => {
    received = resolve;
  });

  let finishContent: (() => void) | undefined;
  let contentRequests = 0;
  const signals: AbortSignal[] = [];
  const values: string[] = [];

  await serve(
    (request, response) => {
      request.resume();

      request.on("end", () => {
        expect(new URL(request.url!, "http://local").pathname).toBe("/content");
        if (++contentRequests === 1) {
          finishContent = () =>
            response.writeHead(200).end(JSON.stringify({ value: "original content" }));

          received();
        } else {
          response.writeHead(200).end(JSON.stringify({ value: "coalesced content" }));
        }
      });
    },
    async (events) => {
      const content = readController.register({
        enabled: true,
        read: ({ signal }) => {
          signals.push(signal);

          return api<{ value: string }>("/content", { signal });
        },
        receive: (result) => {
          values.push(result.value);
        },
      });

      const invalidate = vi.fn(content.queueRefresh);

      const stopContent = watchWorkspaceChanges({
        deviceId: "device",
        workspaceId: "workspace",
        invalidate,
      });

      const changeWorkspace = (): void => {
        events.dispatchEvent(
          new CustomEvent("kiteline:event", {
            detail: { type: "workspace.changed", deviceId: "device", workspaceId: "workspace" },
          }),
        );
      };

      try {
        await incoming;
        changeWorkspace();
        await vi.waitFor(() => expect(invalidate).toHaveBeenCalledOnce());
        changeWorkspace();
        await vi.waitFor(() => expect(invalidate).toHaveBeenCalledTimes(2));
        expect(signals).toHaveLength(1);
        expect(signals[0]?.aborted).toBe(false);
        expect(contentRequests).toBe(1);
        finishContent!();
        finishContent = undefined;
        await content.idle();
        expect(values).toEqual(["original content", "coalesced content"]);
        expect(contentRequests).toBe(2);
      } finally {
        stopContent();
        finishContent?.();
        content.detach();
      }
    },
  );
});

test("a session list retains its published result through a silent HTTP reread failure", async () => {
  let requests = 0;
  let failRead: (() => void) | undefined;

  await serve(
    (request, response) => {
      request.resume();

      request.on("end", () => {
        requests++;
        if (requests === 2) {
          failRead = () => response.destroy();

          return;
        }

        response.writeHead(200).end(
          JSON.stringify({
            id: "list",
            outcome: "succeeded",
            result: { sessions: [], ended: [] },
          }),
        );
      });
    },
    async () => {
      const values: unknown[] = [];

      const reader = readController.register({
        enabled: true,
        read: ({ signal }) => rpc("device", "sessions.list", {}, signal),
        receive: (value) => {
          values.push(value);
        },
      });

      try {
        await reader.idle();
        const reread = reader.refresh();

        await vi.waitFor(() => expect(requests).toBe(2));
        expect(reader.snapshot().busy).toBe(true);
        expect(values).toEqual([{ sessions: [], ended: [] }]);
        failRead!();
        await reread;
        expect(reader.snapshot().busy).toBe(false);
        expect(reader.snapshot().error).toBeUndefined();
        expect(values).toEqual([{ sessions: [], ended: [] }]);
        await reader.refresh();
        expect(reader.snapshot().busy).toBe(false);
        expect(reader.snapshot().error).toBeUndefined();

        expect(values).toEqual([
          { sessions: [], ended: [] },
          { sessions: [], ended: [] },
        ]);

        expect(requests).toBe(3);
      } finally {
        reader.detach();
      }
    },
  );
});

test.each([
  {
    kind: "file.write",
    params: { workspaceId: "w", path: "a.txt", purpose: "upload", size: 4, createOnly: true },
  },
  {
    kind: "file.write",
    params: { workspaceId: "w", path: "a.txt", purpose: "save", size: 4, createOnly: false },
  },
  {
    kind: "file.write",
    params: { workspaceId: "w", name: "a.txt", purpose: "attachment", size: 4 },
  },
] as const)(
  "events establishment and recovery do not cancel $kind $params.purpose",
  async (item) => {
    let received!: () => void;

    const incoming = new Promise<void>((resolve) => {
      received = resolve;
    });

    let complete!: () => void;
    const ready = { channelId: "channel", meta: { size: 4 } };

    await serve(
      (request, response) => {
        let body = "";

        request.setEncoding("utf8");
        request.on("data", (chunk: string) => (body += chunk));

        request.on("end", () => {
          expect(JSON.parse(body)).toEqual(item);
          complete = () => response.writeHead(200).end(JSON.stringify(ready));
          received();
        });
      },
      async (events) => {
        const opened = openChannel("device", item.kind, item.params);
        const settled = vi.fn();

        void opened.then(settled, settled);
        await incoming;
        events.dispatchEvent(new Event("kiteline:connected"));
        await setImmediate();
        events.dispatchEvent(new Event("kiteline:connected"));
        await setImmediate();
        expect(settled).not.toHaveBeenCalled();
        complete();
        await expect(opened).resolves.toEqual(ready);
      },
    );
  },
);

test("a silent terminal reservation can be released and requested after recovery", async () => {
  let received!: () => void;

  const incoming = new Promise<void>((resolve) => {
    received = resolve;
  });

  let healthy = false;
  let requests = 0;
  const ready = { channelId: "recovered", meta: { size: 4 } };

  await serve(
    (request, response) => {
      requests++;
      request.resume();
      if (healthy) {
        response.writeHead(200).end(JSON.stringify(ready));
      } else {
        received();
      }
    },
    async (events) => {
      const params = { workspaceId: "w", sessionId: "s" };
      const opened = openTerminalChannel("device", params);
      const failed = expect(opened).rejects.toMatchObject({ category: "connection" });

      await incoming;
      events.dispatchEvent(new Event("kiteline:connected"));
      await failed;
      healthy = true;
      await expect(openTerminalChannel("device", params)).resolves.toEqual(ready);
      expect(requests).toBe(2);
    },
  );
});

test("a truncated 200 JSON body is unreachable, while malformed JSON and business errors remain errors", async () => {
  let interrupt!: () => void;

  await serve(
    (request, response) => {
      const path = new URL(request.url!, "http://local").pathname;

      if (path === "/partial") {
        response.writeHead(200, { "content-type": "application/json" });
        response.write('{"devices":');
        interrupt = () => response.destroy();
      } else if (path === "/invalid") {
        response.writeHead(200).end("invalid JSON");
      } else {
        response
          .writeHead(500)
          .end(JSON.stringify({ error: { code: "io_error", message: "Explicit server error" } }));
      }
    },
    async (_events, headers) => {
      const result = api("/partial").catch((error: unknown) => error);

      await headers;
      await setImmediate();
      interrupt();
      const failure = await result;

      expect(failure).toMatchObject({ code: "io_error", category: "connection" });
      await expect(api("/invalid")).rejects.toBeInstanceOf(SyntaxError);

      await expect(api("/business")).rejects.toMatchObject({
        code: "io_error",
        message: "Explicit server error",
        category: "response",
      });
    },
  );
});

test.each(["first page", "continuation", "release response", "inactive release response"] as const)(
  "directory recovery preserves contiguous entries and returns a late %s cursor",
  async (phase) => {
    const agent = createDirectoryAgent();
    const entries = ["a", "b", "c", "d", "e", "f"];

    agent.set(".", entries);
    const requests = new Map<string, AbortController>();
    let holdNext = false;
    let holdRelease = false;
    let complete: (() => void) | undefined;
    let heldCursor: string | undefined;
    let received!: () => void;

    const incoming = new Promise<void>((resolve) => {
      received = resolve;
    });

    await serve(
      (request, response) => {
        const path = new URL(request.url!, "http://local").pathname;

        if (request.method === "DELETE") {
          const id = decodeURIComponent(path.slice(path.lastIndexOf("/") + 1));
          const active = requests.get(id);

          active?.abort();
          response.writeHead(200).end(JSON.stringify({ found: !!active }));

          return;
        }

        let body = "";

        request.setEncoding("utf8");
        request.on("data", (chunk: string) => (body += chunk));

        request.on("end", () => {
          void (async () => {
            const input = record(JSON.parse(body));
            const id = string(input.id);
            const params = record(input.params);

            if (input.method === "cursors.release") {
              await agent.release(string(params.id));
              if (holdRelease) {
                holdRelease = false;

                complete = () =>
                  response
                    .writeHead(200)
                    .end(JSON.stringify({ id, outcome: "succeeded", result: {} }));

                received();

                return;
              }

              response.writeHead(200).end(JSON.stringify({ id, outcome: "succeeded", result: {} }));

              return;
            }

            expect(input.method).toBe("files.list");
            const controller = new AbortController();

            requests.set(id, controller);

            const result = await agent.list(
              { path: string(params.path), cursor: optionalString(params.cursor) },
              controller.signal,
            );

            requests.delete(id);
            const reply = JSON.stringify({ id, outcome: "succeeded", result });

            if (holdNext) {
              holdNext = false;
              heldCursor = result.entries.nextCursor;
              complete = () => response.writeHead(200).end(reply);
              received();

              return;
            }

            response.writeHead(200).end(reply);
          })().catch((error: unknown) => {
            response.destroy(error instanceof Error ? error : new Error(String(error)));
          });
        });
      },
      async (events) => {
        const store = createDirectoryPages({
          deviceId: "device",
          workspaceId: "workspace",
          onListed: () => {},
        });

        store.setActive(true);
        try {
          if (phase !== "first page") {
            await store.load(".", "refresh");
          }

          let reading: Promise<unknown>;

          if (phase === "inactive release response") {
            holdRelease = true;
            store.setActive(false);
            reading = Promise.resolve();
          } else if (phase === "release response") {
            holdRelease = true;
            reading = store.load(".", "background");
          } else {
            holdNext = true;
            reading = store.load(".", phase === "continuation" ? "append" : "refresh");
          }

          await incoming;
          events.dispatchEvent(new Event("kiteline:connected"));
          if (phase === "inactive release response") {
            store.setActive(true);
            reading = store.load(".", "background");
          }

          await reading;
          await vi.waitFor(() => expect(store.snapshot()["."]?.busy).toBe(false));
          const current = store.snapshot()["."];

          expect(current?.listing?.entries.items.map((entry) => entry.name)).toEqual(
            entries.slice(0, phase === "continuation" ? 4 : 2),
          );

          expect(current?.error).toBeUndefined();
          if (phase === "first page") {
            expect(agent.live()).toContain(heldCursor);
          }

          const release = complete;

          complete = undefined;
          release?.();
          await vi.waitFor(() => expect(agent.live()).toEqual([current?.cursor]));
          expect(store.snapshot()["."]).toBe(current);
        } finally {
          complete?.();
          store.dispose();
          await agent.expire();
        }
      },
    );
  },
);

test("recovery releases a hung JSON body and lets the serial workspace reader refill", async () => {
  let healthy = false;
  let requests = 0;

  await serve(
    (request, response) => {
      requests++;
      request.resume();
      response.writeHead(200, { "content-type": "application/json" });
      if (healthy) {
        response.end(
          JSON.stringify({
            id: "reply",
            outcome: "succeeded",
            result: { sessions: [], ended: [] },
          }),
        );
      } else {
        response.write('{"id":');
      }
    },
    async (events, headers) => {
      const values: unknown[] = [];

      const reader = readController.register({
        enabled: true,
        read: ({ signal }) => rpc("device", "sessions.list", { workspaceId: "workspace" }, signal),
        receive: (value) => {
          values.push(value);
        },
      });

      try {
        await headers;
        await setImmediate();
        healthy = true;
        events.dispatchEvent(new Event("kiteline:connected"));
        await vi.waitFor(() => expect(values).toEqual([{ sessions: [], ended: [] }]));
        expect(requests).toBe(2);
        expect(reader.snapshot().error).toBeUndefined();
      } finally {
        reader.detach();
      }
    },
  );
});

test.each([
  {
    name: "file name search",
    read: () =>
      rpc("device", "files.search", {
        workspaceId: "workspace",
        mode: "name",
        query: "existing",
        includeIgnored: false,
      }),
    result: { matches: [{ path: "existing.txt" }], truncated: false },
  },
  {
    name: "upload target inspection",
    read: () =>
      rpc("device", "files.inspect", {
        workspaceId: "workspace",
        path: "existing.txt",
        suggestCopyName: true,
      }),
    result: { entry: { path: "existing.txt", name: "existing.txt", kind: "file" } },
  },
  {
    name: "manual terminal preflight",
    read: () => api("/api/session"),
    result: { authenticated: true },
  },
])("events recovery leaves an unmanaged $name request alone", async (item) => {
  let received!: () => void;

  const incoming = new Promise<void>((resolve) => {
    received = resolve;
  });

  let complete!: () => void;
  let requests = 0;

  await serve(
    (request, response) => {
      requests++;
      request.resume();

      complete = () =>
        response
          .writeHead(200)
          .end(
            JSON.stringify(
              request.method === "POST"
                ? { id: "reply", outcome: "succeeded", result: item.result }
                : item.result,
            ),
          );

      received();
    },
    async (events) => {
      const result = item.read();

      await incoming;
      events.dispatchEvent(new Event("kiteline:connected"));
      await setImmediate();
      complete();
      await expect(result).resolves.toEqual(item.result);
      expect(requests).toBe(1);
    },
  );
});

test.each([
  { phase: "reservation", dirty: false },
  { phase: "content headers", dirty: false },
  { phase: "content body", dirty: false },
  { phase: "content headers", dirty: true },
])("draft observation at $phase preserves content (dirty: $dirty)", async (item) => {
  const before = diskText({ path: "a.txt", text: "before", revision: "before" });
  const after = diskText({ path: "a.txt", text: "AFTER RECOVERY", revision: "after" });
  let received!: () => void;

  const incoming = new Promise<void>((resolve) => {
    received = resolve;
  });

  let healthy = false;
  let reservations = 0;
  let contents = 0;

  await serve(
    (request, response) => {
      const path = new URL(request.url!, "http://local").pathname;

      request.resume();
      if (request.method === "DELETE") {
        response.writeHead(200).end(JSON.stringify({ found: true }));

        return;
      }

      if (request.method === "POST") {
        reservations++;
        if (!healthy && item.phase === "reservation") {
          received();

          return;
        }

        response.writeHead(200).end(
          JSON.stringify({
            channelId: `read-${reservations}`,
            meta: { ...after.meta, targetPath: "a.txt" },
          }),
        );

        return;
      }

      expect(path).toMatch(/^\/api\/channels\/read-\d+\/content$/);
      contents++;
      if (!healthy) {
        if (item.phase === "content body") {
          response.writeHead(200).write("AFTER");
        }

        received();

        return;
      }

      response.writeHead(200).end(after.raw);
    },
    async (events) => {
      const store = new DraftStore();

      store.observeDevices([
        { id: "device", name: "Device", status: "online", lastSeenAt: null, editorBytes: 1024 },
      ]);

      const draft = store.open(
        { ...before.target, deviceName: "Device", workspaceName: "Workspace" },
        before,
      );

      if (item.dirty) {
        store.update(draft, draft.state!.update({ changes: { from: 6, insert: " local" } }).state);
      }

      const priorFailure = new Error("An earlier explicit operation failed");

      draft.error = priorFailure;

      const reader = readController.register({
        enabled: true,
        resource: deviceFilesResource(draft.deviceId),
        read: (io) => store.observe(draft, io),
      });

      try {
        await incoming;
        expect(draft.state!.doc.toString()).toBe(item.dirty ? "before local" : "before");
        healthy = true;
        events.dispatchEvent(new Event("kiteline:connected"));

        await vi.waitFor(() => {
          if (item.dirty) {
            expect(draft.diskChanged).toBe(true);
          } else {
            expect(draft.state!.doc.toString()).toBe(after.text);
          }
        });

        expect(draft.state!.doc.toString()).toBe(item.dirty ? "before local" : after.text);
        expect(isDirty(draft)).toBe(item.dirty);
        expect(draft.revision).toBe(item.dirty ? "before" : "after");
        expect(draft.observationError).toBeUndefined();
        expect(draft.error).toBe(priorFailure);
        expect(reservations).toBe(2);
        expect(contents).toBe(item.phase === "reservation" ? 1 : 2);
      } finally {
        reader.detach();
      }
    },
  );
});

test("an original file content stream keeps consuming across events recovery", async () => {
  let complete!: () => void;

  await serve(
    (_request, response) => {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.write("first");
      complete = () => response.end(" second");
    },
    async (events, headers) => {
      const reading = request("/api/channels/channel/content", {}, (response) => response.text());

      await headers;
      await setImmediate();
      events.dispatchEvent(new Event("kiteline:connected"));
      await setImmediate();
      complete();
      await expect(reading).resolves.toBe("first second");
    },
  );
});

async function directoryHttp(
  run: (fixture: {
    agent: ReturnType<typeof createDirectoryAgent>;
    store: ReturnType<typeof createDirectoryPages>;
    events: EventTarget;
    requests: string[];
  }) => Promise<void>,
): Promise<void> {
  const agent = createDirectoryAgent();

  agent.set(".", ["a", "b", "c"]);
  agent.set("canonical", ["a", "b", "c"]);
  agent.alias("alias", "canonical");
  const requests: string[] = [];

  await serve(
    (request, response) => {
      if (request.method === "DELETE") {
        request.resume();
        response.writeHead(200).end(JSON.stringify({ found: false }));

        return;
      }

      let body = "";

      request.setEncoding("utf8");

      request.on("data", (chunk: string) => {
        body += chunk;
      });

      request.on("end", () => {
        void (async () => {
          const input = record(JSON.parse(body));
          const params = record(input.params);
          const method = string(input.method);

          requests.push(method);
          let result: unknown;

          if (method === "files.list") {
            result = await agent.list(
              { path: string(params.path), cursor: optionalString(params.cursor) },
              new AbortController().signal,
            );
          } else {
            expect(method).toBe("cursors.release");
            await agent.release(string(params.id));
            result = {};
          }

          response
            .writeHead(200)
            .end(JSON.stringify({ id: string(input.id), outcome: "succeeded", result }));
        })().catch((error: unknown) => {
          response.destroy(error instanceof Error ? error : new Error(String(error)));
        });
      });
    },
    async (events) => {
      const store = createDirectoryPages({
        deviceId: "device",
        workspaceId: "workspace",
        onListed: () => {},
      });

      try {
        await run({ agent, store, events, requests });
      } finally {
        store.dispose();
        await agent.expire();
      }
    },
  );
}

test.each(["enabled child", "collapsed child"] as const)(
  "recovery replaces a group refresh without resuming its old command (%s)",
  async (visibility) => {
    await directoryHttp(async ({ agent, store, events, requests }) => {
      agent.set(".", ["root.txt"]);
      agent.set("child", ["inside.txt"]);
      const activePaths = [".", "child"];

      store.setActive(true, activePaths);

      await vi.waitFor(() => {
        expect(store.snapshot()["."]).toMatchObject({ busy: false, listing: { path: "." } });
        expect(store.snapshot().child).toMatchObject({ busy: false, listing: { path: "child" } });
      });

      const countListings = (): number =>
        requests.filter((method) => method === "files.list").length;

      const initialRequests = countListings();
      const initialReads = agent.log.filter((line) => line.startsWith("read ")).length;
      const finishParent = agent.hold(".");
      const finishChild = agent.hold("child");

      try {
        store.refresh();

        await vi.waitFor(() => {
          expect(countListings()).toBe(initialRequests + activePaths.length);

          expect(agent.log.filter((line) => line.startsWith("read "))).toHaveLength(
            initialReads + activePaths.length,
          );
        });

        const childVisible = visibility === "enabled child";
        const recoveryPaths = childVisible ? activePaths : ["."];

        if (childVisible) {
          agent.fail("child", new Error("Controlled child HTTP disconnection"));
        } else {
          store.setActive(true, recoveryPaths);
        }

        const beforeRecovery = countListings();

        events.dispatchEvent(new Event("kiteline:connected"));

        await vi.waitFor(() => {
          expect(countListings()).toBe(beforeRecovery + recoveryPaths.length);
          expect(store.snapshot()["."]?.busy).toBe(false);
          expect(store.snapshot().child?.busy).toBe(false);
        });

        expect(store.snapshot().child?.error).toBeUndefined();

        expect(store.snapshot().child?.listing?.entries.items.map(({ name }) => name)).toEqual([
          "inside.txt",
        ]);

        finishParent();
        finishChild();
        await vi.waitFor(() => expect(agent.live()).toEqual([]));
        await setImmediate();
        expect(countListings()).toBe(beforeRecovery + recoveryPaths.length);
        expect(store.snapshot().child?.error).toBeUndefined();
      } finally {
        finishParent();
        finishChild();
      }
    });
  },
);

test("a newly visible directory suppresses connection failures and retains content on recovery", async () => {
  let failing = true;
  const listed: string[] = [];

  await serve(
    (request, response) => {
      if (request.method === "DELETE") {
        request.resume();
        response.writeHead(200).end(JSON.stringify({ found: false }));

        return;
      }

      let body = "";

      request.setEncoding("utf8");

      request.on("data", (chunk: string) => {
        body += chunk;
      });

      request.on("end", () => {
        const input = record(JSON.parse(body));

        expect(input.method).toBe("files.list");
        const path = string(record(input.params).path);

        listed.push(path);
        if (path === "child" && failing) {
          response.destroy();

          return;
        }

        response.writeHead(200).end(
          JSON.stringify({
            id: input.id,
            outcome: "succeeded",
            result: {
              path,
              resolvedPath: `/project/${path}`,
              entries: {
                items:
                  path === "."
                    ? [{ path: "child", name: "child", kind: "directory" }]
                    : [{ path: "child/current.txt", name: "current.txt", kind: "file" }],
                truncated: false,
              },
            },
          }),
        );
      });
    },
    async (events) => {
      const store = createDirectoryPages({
        deviceId: "device",
        workspaceId: "workspace",
        onListed: () => {},
      });

      try {
        store.setActive(true, ["."]);

        await vi.waitFor(() =>
          expect(store.snapshot()["."]).toMatchObject({ busy: false, listing: { path: "." } }),
        );

        const opening = store.load("child", "refresh");

        store.setActive(true, [".", "child"]);
        await opening;
        expect(listed).toEqual([".", "child"]);

        expect(store.snapshot().child).toMatchObject({
          busy: false,
        });

        expect(store.snapshot().child?.error).toBeUndefined();
        expect(store.snapshot().child?.listing).toBeUndefined();

        failing = false;
        await store.load("child", "refresh");
        expect(store.snapshot().child?.error).toBeUndefined();

        expect(store.snapshot().child?.listing?.entries.items.map(({ name }) => name)).toEqual([
          "current.txt",
        ]);

        failing = true;
        events.dispatchEvent(new Event("kiteline:connected"));

        await vi.waitFor(() => {
          expect(listed.filter((path) => path === "child")).toHaveLength(3);
          expect(store.snapshot().child?.busy).toBe(false);
          expect(store.snapshot()["."]?.busy).toBe(false);
        });

        expect(store.snapshot().child?.error).toBeUndefined();

        expect(store.snapshot().child?.listing?.entries.items.map(({ name }) => name)).toEqual([
          "current.txt",
        ]);
      } finally {
        store.dispose();
      }
    },
  );
});

test("a cold visible directory starts its first HTTP listing from activation", async () => {
  await directoryHttp(async ({ store, requests }) => {
    store.setActive(true, ["."]);

    await vi.waitFor(() =>
      expect(store.snapshot()["."]?.listing?.entries.items.map(({ name }) => name)).toEqual([
        "a",
        "b",
      ]),
    );

    expect(requests.filter((method) => method === "files.list")).toHaveLength(1);
  });
});

test("an alias disposed during canonical cleanup cannot register another directory", async () => {
  await directoryHttp(async ({ agent, store, events }) => {
    store.setActive(true);
    await store.load("canonical", "refresh");
    let publications = 0;

    const count = store.subscribe(() => {
      publications++;
    });

    const exit = store.subscribe(() => {
      const pages = store.snapshot();

      if (!pages.canonical?.cursor && pages.canonical?.listing && pages.alias?.busy) {
        exit();
        store.dispose();
      }
    });

    await store.load("alias", "refresh");
    await vi.waitFor(() => expect(agent.live()).toEqual([]));
    const before = publications;

    events.dispatchEvent(new Event("kiteline:connected"));
    expect(publications).toBe(before);
    exit();
    count();
  });
});

function sendRpcResult(response: ServerResponse, id: string, result: unknown): void {
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ id, outcome: "succeeded", result }));
}

function sendUnknownSaveReceipt(response: ServerResponse): void {
  response.end(
    JSON.stringify({
      id: "save",
      outcome: "unknown",
      error: { code: "io_error", message: "The original operation result is unavailable" },
    }),
  );
}

test.each(["succeeded", "unknown"] as const)(
  "a real file save permits same-device directory and content reads before its %s receipt",
  async (outcome) => {
    const originalText = "base";
    const submittedText = "next";
    const submittedBytes = new TextEncoder().encode(submittedText).length;
    const directory = createDirectoryAgent();

    directory.set(".", ["before-a", "before-b", "before-c"]);
    const oldListingReply = deferred<() => void>();
    const writeReply = deferred<() => void>();
    const contents = new Map<string, string>();
    const calls: string[] = [];
    let written = false;
    let listings = 0;
    let channels = 0;
    let releaseOld: (() => void) | undefined;
    let releaseWrite: (() => void) | undefined;

    await serve(
      (request, response) => {
        void (async () => {
          const path = new URL(request.url!, "http://local").pathname;

          if (request.method === "DELETE") {
            request.resume();
            response.end(JSON.stringify({ found: false }));

            return;
          }

          if (request.method === "PUT") {
            let body = "";

            for await (const chunk of request) {
              body += String(chunk);
            }

            expect(body).toBe(submittedText);

            writeReply.resolve(() => {
              written = true;
              directory.set(".", ["after.txt"]);
              if (outcome === "unknown") {
                response.destroy();
              } else {
                sendRpcResult(response, "save", {
                  path: "a.txt",
                  size: submittedBytes,
                  revision: "after",
                });
              }
            });

            return;
          }

          if (path === "/api/devices/device/requests/save") {
            calls.push("check save");
            sendUnknownSaveReceipt(response);

            return;
          }

          if (request.method === "GET") {
            const text = contents.get(path);

            if (text === undefined) {
              throw new Error(`Unknown content request: ${path}`);
            }

            response.end(text);

            return;
          }

          let body = "";

          for await (const chunk of request) {
            body += String(chunk);
          }

          const input = record(JSON.parse(body));
          const params = record(input.params);

          if (input.kind === "file.write") {
            calls.push("write channel");

            response.end(
              JSON.stringify({
                channelId: "save",
                meta: {
                  size: submittedBytes,
                  targetPath: string(params.path),
                },
              }),
            );

            return;
          }

          if (input.kind === "file.read") {
            expect(params.workspaceId).toBe("another-workspace");
            const device = path.includes("/other-device/") ? "other-device" : "device";

            calls.push(`${device} content`);
            const text = written ? "after" : "before";
            const channelId = `content-${channels++}`;

            contents.set(`/api/channels/${channelId}/content`, text);

            response.end(
              JSON.stringify({
                channelId,
                meta: {
                  size: new TextEncoder().encode(text).length,
                  contentType: "text/plain",
                  filename: "a.txt",
                  targetPath: "a.txt",
                  revision: text,
                  bom: false,
                  lineEnding: "lf",
                },
              }),
            );

            return;
          }

          const id = string(input.id);
          const method = string(input.method);

          calls.push(method);
          if (method === "files.list") {
            expect(params.workspaceId).toBe("another-workspace");

            const result = await directory.list(
              { path: string(params.path), cursor: optionalString(params.cursor) },
              new AbortController().signal,
            );

            const reply = () => sendRpcResult(response, id, result);

            if (++listings === 1) {
              oldListingReply.resolve(reply);
            } else {
              reply();
            }
          } else if (method === "cursors.release") {
            await directory.release(string(params.id));
            sendRpcResult(response, id, { released: true });
          } else {
            throw new Error(`Unexpected file method: ${method}`);
          }
        })().catch((error: Error) => response.destroy(error));
      },
      async () => {
        const pages = createDirectoryPages({
          deviceId: "device",
          workspaceId: "another-workspace",
          onListed() {},
        });

        const store = new DraftStore();

        store.observeDevices([
          { id: "device", name: "Device", status: "online", lastSeenAt: null, editorBytes: 1024 },
        ]);

        const draft = store.open(
          {
            deviceId: "device",
            workspaceId: "workspace",
            path: "a.txt",
            deviceName: "Device",
            workspaceName: "Workspace",
          },
          diskText({ path: "a.txt", text: originalText, revision: "base" }),
        );

        store.update(
          draft,
          draft.state!.update({
            changes: { from: 0, to: originalText.length, insert: submittedText },
          }).state,
        );

        const delivered: string[] = [];
        let saving: ReturnType<DraftStore["save"]> | undefined;

        const contentOptions = (
          deviceId: string,
        ): ReadOptions<Awaited<ReturnType<typeof readContent>>> => ({
          enabled: true,
          resource: deviceFilesResource(deviceId),
          read: ({ signal }) =>
            readContent({ deviceId, workspaceId: "another-workspace", path: "a.txt" }, signal),
          receive(value) {
            if (value.kind === "text") {
              delivered.push(`${deviceId}:${value.value.text}`);
            }
          },
        });

        const sameDeviceContent = readController.register({
          ...contentOptions("device"),
          enabled: false,
        });

        const otherDeviceContent = readController.register({
          ...contentOptions("other-device"),
          enabled: false,
        });

        try {
          pages.setActive(true, ["."]);
          releaseOld = await oldListingReply.promise;
          saving = store.save(draft);
          releaseWrite = await writeReply.promise;
          releaseOld();
          releaseOld = undefined;
          await vi.waitFor(() => expect(directory.log).toContain("released"));
          expect(pages.snapshot()["."]?.listing).toBeUndefined();
          sameDeviceContent.update(contentOptions("device"));
          otherDeviceContent.update(contentOptions("other-device"));

          await Promise.all([
            pages.load(".", "refresh"),
            sameDeviceContent.idle(),
            otherDeviceContent.idle(),
          ]);

          expect(delivered).toContain("device:before");
          expect(delivered).toContain("other-device:before");

          expect(pages.snapshot()["."]?.listing?.entries.items.map(({ name }) => name)).toEqual([
            "before-a",
            "before-b",
          ]);

          expect(calls.filter((call) => call === "files.list")).toHaveLength(2);
          await sameDeviceContent.refresh();
          expect(calls.filter((call) => call === "device content")).toHaveLength(2);
          releaseWrite();
          releaseWrite = undefined;
          const result = await saving;

          expect(result.kind).toBe(outcome === "succeeded" ? "saved" : "failed");
          const checks = calls.filter((call) => call === "check save");

          expect(checks).toHaveLength(outcome === "unknown" ? 1 : 0);
          if (outcome === "unknown") {
            expect(draft.unknownSave?.path).toBe("a.txt");
          }

          await vi.waitFor(() =>
            expect(
              pages.snapshot()["."]?.listing?.entries.items.map((entry) => entry.name),
            ).toEqual(["after.txt"]),
          );

          await sameDeviceContent.idle();
          expect(delivered).toContain("device:after");
          expect(calls.filter((call) => call === "files.list")).toHaveLength(3);
          expect(calls.filter((call) => call === "device content")).toHaveLength(3);
          expect(calls.filter((call) => call === "other-device content")).toHaveLength(1);
          expect(directory.live()).toEqual([]);
        } finally {
          releaseOld?.();
          releaseWrite?.();
          await saving;
          pages.dispose();
          sameDeviceContent.detach();
          otherDeviceContent.detach();
          store.clear();
          await directory.expire();
        }
      },
    );
  },
);

test("disk inspection retries are ordinary commands that abort on recovery and preserve a prior save failure", async () => {
  const readMetadata = deferred<() => void>();
  const readBody = deferred<() => void>();
  const resumedBody = deferred<() => void>();
  let inspections = 0;
  let releaseMetadata: (() => void) | undefined;
  let releaseBody: (() => void) | undefined;
  let releaseResumed: (() => void) | undefined;
  const disk = diskText({ path: "a.txt", text: "disk", revision: "disk" });

  await serve(
    (request, response) => {
      void (async () => {
        const path = new URL(request.url!, "http://local").pathname;

        if (request.method === "DELETE") {
          request.resume();
          response.end(JSON.stringify({ found: false }));
        } else if (request.method === "PUT") {
          request.resume();

          response.end(
            JSON.stringify({
              outcome: "failed",
              error: { code: "permission_denied", message: "The save was denied" },
            }),
          );
        } else if (request.method === "POST") {
          let body = "";

          for await (const chunk of request) {
            body += String(chunk);
          }

          const input = record(JSON.parse(body));

          if (input.kind === "file.write") {
            response.end(
              JSON.stringify({
                channelId: "save",
                meta: { targetPath: "a.txt", size: disk.meta.size },
              }),
            );
          } else {
            inspections++;

            const reply = () =>
              response.end(
                JSON.stringify({
                  channelId: `inspection-${inspections}`,
                  meta: { ...disk.meta, targetPath: "a.txt" },
                }),
              );

            if (inspections === 2) {
              readMetadata.resolve(reply);
            } else {
              reply();
            }
          }
        } else if (path === "/api/channels/inspection-1/content") {
          response.destroy();
        } else if (path === "/api/channels/inspection-2/content") {
          readBody.resolve(() => response.end(disk.raw));
        } else if (path === "/api/channels/inspection-3/content") {
          resumedBody.resolve(() => response.end(disk.raw));
        } else {
          throw new Error(`Unexpected disk inspection request: ${path}`);
        }
      })().catch((error: Error) => response.destroy(error));
    },
    async (events) => {
      const store = new DraftStore();

      store.observeDevices([
        { id: "device", name: "Device", status: "online", lastSeenAt: null, editorBytes: 1024 },
      ]);

      const draft = store.open(
        {
          deviceId: "device",
          workspaceId: "workspace",
          path: "a.txt",
          deviceName: "Device",
          workspaceName: "Workspace",
        },
        diskText({ path: "a.txt", text: "base", revision: "base" }),
      );

      try {
        expect(await store.save(draft)).toMatchObject({ kind: "failed" });
        const saveFailure = draft.error;

        expect(saveFailure).toMatchObject({ code: "permission_denied" });

        expect(await store.inspect(draft)).toMatchObject({
          kind: "failed",
          error: { category: "connection" },
        });

        expect(draft.error).toBe(saveFailure);
        const retry = store.inspect(draft);

        expect(store.canSave(draft)).toBe(false);
        releaseMetadata = await readMetadata.promise;
        expect(store.canSave(draft)).toBe(false);
        releaseMetadata();
        releaseMetadata = undefined;
        releaseBody = await readBody.promise;
        expect(draft.error).toBe(saveFailure);
        events.dispatchEvent(new Event("kiteline:connected"));

        expect(await retry).toMatchObject({
          kind: "failed",
          error: { category: "connection" },
        });

        expect(draft.operation).toBeUndefined();
        expect(store.canSave(draft)).toBe(true);
        releaseBody();
        releaseBody = undefined;
        events.dispatchEvent(new Event("kiteline:connected"));
        await setImmediate();
        expect(inspections).toBe(2);
        expect(draft.state!.doc.toString()).toBe("base");
        const explicitRetry = store.inspect(draft);

        releaseResumed = await resumedBody.promise;
        expect(store.canSave(draft)).toBe(false);
        releaseResumed();
        releaseResumed = undefined;

        expect(await explicitRetry).toMatchObject({
          kind: "read",
          disk: { raw: disk.raw, meta: { revision: disk.meta.revision }, target: disk.target },
          unconfirmedSave: false,
        });

        expect(draft.error).toBe(saveFailure);
        expect(store.canSave(draft)).toBe(true);
        expect(inspections).toBe(3);
      } finally {
        releaseMetadata?.();
        releaseBody?.();
        releaseResumed?.();
        store.clear();
      }
    },
  );
});

test("an unknown save blocks an old independent inspection while its explicit confirmation survives recovery", async () => {
  const confirmationBody = deferred<() => void>();
  let releaseConfirmation: (() => void) | undefined;
  let reads = 0;
  let writes = 0;
  const saved = diskText({ path: "a.txt", text: "next", revision: "saved" });

  await serve(
    (request, response) => {
      void (async () => {
        const path = new URL(request.url!, "http://local").pathname;

        if (request.method === "DELETE") {
          request.resume();
          response.end(JSON.stringify({ found: false }));
        } else if (request.method === "PUT") {
          let body = "";

          for await (const chunk of request) {
            body += String(chunk);
          }

          expect(body).toBe(saved.raw);
          writes++;
          response.destroy();
        } else if (request.method === "POST") {
          let body = "";

          for await (const chunk of request) {
            body += String(chunk);
          }

          const input = record(JSON.parse(body));

          if (input.kind === "file.write") {
            response.end(
              JSON.stringify({ channelId: "save", meta: { ...saved.meta, targetPath: "a.txt" } }),
            );
          } else {
            response.end(
              JSON.stringify({
                channelId: `read-${++reads}`,
                meta: { ...saved.meta, targetPath: "a.txt" },
              }),
            );
          }
        } else if (path === "/api/devices/device/requests/save") {
          sendUnknownSaveReceipt(response);
        } else if (path === "/api/channels/read-1/content") {
          response.destroy();
        } else if (path === "/api/channels/read-2/content") {
          confirmationBody.resolve(() => response.end(saved.raw));
        } else {
          throw new Error(`Unexpected confirmation request: ${path}`);
        }
      })().catch((error: Error) => response.destroy(error));
    },
    async (events) => {
      const store = new DraftStore();

      store.observeDevices([
        { id: "device", name: "Device", status: "online", lastSeenAt: null, editorBytes: 1024 },
      ]);

      const draft = store.open(
        {
          deviceId: "device",
          workspaceId: "workspace",
          path: "a.txt",
          deviceName: "Device",
          workspaceName: "Workspace",
        },
        diskText({ path: "a.txt", text: "base", revision: "base" }),
      );

      try {
        expect(await store.inspect(draft)).toMatchObject({
          kind: "failed",
          error: { category: "connection" },
        });

        store.update(
          draft,
          draft.state!.update({
            changes: { from: 0, to: draft.state!.doc.length, insert: saved.text },
          }).state,
        );

        expect(await store.save(draft)).toMatchObject({
          kind: "failed",
          error: { outcome: "unknown" },
        });

        events.dispatchEvent(new Event("kiteline:connected"));
        await setImmediate();
        expect(reads).toBe(1);
        expect(draft.operation).toBeUndefined();
        expect(draft.unknownSave?.path).toBe("a.txt");
        expect(await store.inspect(draft)).toEqual({ kind: "ignored" });

        const confirming = store.check(draft);

        releaseConfirmation = await confirmationBody.promise;
        const confirmation = draft.operation;

        expect(confirmation?.kind).toBe("checking");
        events.dispatchEvent(new Event("kiteline:connected"));
        expect(draft.operation).toBe(confirmation);
        releaseConfirmation();
        releaseConfirmation = undefined;
        expect(await confirming).toMatchObject({ kind: "read", unconfirmedSave: true });
        expect(draft.unknownSave?.path).toBe("a.txt");
        expect(draft.revision).toBe("base");
        expect(draft.error).toMatchObject({ outcome: "unknown" });
        expect(writes).toBe(1);
      } finally {
        releaseConfirmation?.();
        store.clear();
      }
    },
  );
});
