import type { ServerResponse } from "node:http";
import { afterEach, assert, beforeEach, expect, test, vi } from "vitest";
import {
  GitActions,
  type GitCompletion,
  type GitTarget,
  type GitWriteTarget,
} from "../src/git/actions";
import type { WorkspaceTarget } from "../src/lib/navigation";
import type { ComposeTarget } from "../src/terminal/compose-drafts";
import { composeDraftsKey, TabDrafts } from "../src/workspace/tab-drafts";
import { deferred } from "./connection-transport";
import { serveRpc, succeed, type RpcRequest } from "./support/rpc-http";

beforeEach(() => {
  vi.stubGlobal("window", new EventTarget());
  const values: Map<string, string> = new Map();

  vi.stubGlobal("sessionStorage", {
    getItem: (key: string): string | null => values.get(key) ?? null,
    setItem: (key: string, value: string): void => {
      values.set(key, value);
    },
    removeItem: (key: string): void => {
      values.delete(key);
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("message subscriptions stay with their repository and do not refresh operation consumers", () => {
  const drafts: TabDrafts = new TabDrafts();
  const actions: GitActions = new GitActions(drafts);
  const first = { deviceId: "d", workspaceId: "w", repoId: "one" };
  const second = { ...first, repoId: "two" };

  let activity = 0;
  let firstChanges = 0;
  let secondChanges = 0;

  actions.subscribe(() => activity++);

  const unsubscribe: () => void = actions
    .get(first)
    .message.subscribe((): number => firstChanges++);

  actions.get(second).message.subscribe((): number => secondChanges++);
  actions.get(first).message.setText("first message");
  actions.get(second).message.setText("second message");
  expect(activity).toBe(0);
  expect(firstChanges).toBe(1);
  expect(secondChanges).toBe(1);
  expect(actions.get(first).message.snapshot().text).toBe("first message");
  unsubscribe();
  actions.get(first).message.setText("retained without a view");
  expect(firstChanges).toBe(1);
  drafts.clear();
  actions.clear();
  expect(activity).toBe(1);
  expect(actions.get(first).message.snapshot().text).toBe("");
  expect(actions.get(second).message.snapshot().text).toBe("");
});

test("a commit message survives a reload on its own, one per repository", (): void => {
  const actions: GitActions = new GitActions(new TabDrafts());
  const target: GitTarget = { deviceId: "device", workspaceId: "shop", repoId: "shipping" };
  const other: GitTarget = { ...target, repoId: "products" };

  actions.get(target).message.setText("Reduce the shipping fee");
  actions.get(other).message.setText("Add product");

  const refreshed: TabDrafts = new TabDrafts();
  const restored: GitActions = new GitActions(refreshed);

  expect(restored.get(target).message.snapshot().text).toBe("Reduce the shipping fee");
  expect(restored.get(other).message.snapshot().text).toBe("Add product");
  expect(refreshed.clear()).toBe(true);
  restored.clear();
  expect(new TabDrafts().commitMessage(target).snapshot().text).toBe("");
});

test("editing a different repository after a storage read failure leaves unread drafts intact", (): void => {
  const products: GitTarget = { deviceId: "device", workspaceId: "shop", repoId: "products" };
  const shipping: GitTarget = { ...products, repoId: "shipping" };

  new GitActions(new TabDrafts()).get(products).message.setText("Original message");

  vi.spyOn(sessionStorage, "getItem").mockImplementationOnce((): never => {
    throw new Error("Drafts unavailable");
  });

  const drafts: TabDrafts = new TabDrafts();
  const blocked: GitActions = new GitActions(drafts);

  expect(blocked.get(shipping).message.snapshot().storageError).toBe(true);
  expect(drafts.hasUnsavedText()).toBe(false);
  expect(drafts.hasDrafts()).toBe(true);
  blocked.get(shipping).message.setText("New message");
  expect(blocked.get(shipping).message.snapshot().text).toBe("New message");
  expect(blocked.get(shipping).message.snapshot().storageError).toBe(true);
  expect(drafts.hasUnsavedText()).toBe(true);
  expect(new TabDrafts().commitMessage(products).snapshot().text).toBe("Original message");
  expect(drafts.clear()).toBe(true);
  blocked.clear();
  expect(new TabDrafts().commitMessage(products).snapshot().text).toBe("");
  blocked.get(shipping).message.setText("After login");
  expect(new TabDrafts().commitMessage(shipping).snapshot().text).toBe("After login");
});

test("a blocked tab store preserves editing and reports unsaved text and failed sign-out cleanup", (): void => {
  vi.stubGlobal("sessionStorage", undefined);
  const drafts: TabDrafts = new TabDrafts();
  const actions: GitActions = new GitActions(drafts);
  const target: GitTarget = { deviceId: "device", workspaceId: "shop", repoId: "shipping" };

  actions.get(target).message.setText("Local text");
  expect(actions.get(target).message.snapshot().text).toBe("Local text");
  expect(drafts.hasUnsavedText()).toBe(true);
  expect(drafts.clear()).toBe(false);
  actions.clear();
});

test("an unconfirmed Git write keeps its request identity, message and diagnostics", async () => {
  let finish!: (response: Response) => void;

  const fetch = vi.spyOn(globalThis, "fetch").mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );

  const actions: GitActions = new GitActions(new TabDrafts());

  const target = {
    deviceId: "device",
    workspaceId: "work",
    repoId: "repo",
    commonDir: "/repo/.git",
  };

  actions.get(target).message.setText("keep this message");

  const pending = actions.run(target, "git.commit", {
    message: "keep this message",
    indexToken: "index",
  });

  const id = actions.get(target).request!.id;

  actions.dismiss(target);
  expect(actions.get(target).request?.id).toBe(id);
  expect(actions.get(target).request?.method).toBe("git.commit");
  const linked = { ...target, workspaceId: "other", repoId: "linked" };

  expect(actions.pending(linked)?.method).toBe("git.commit");
  expect(actions.pending({ ...linked, deviceId: "other-device" })).toBeUndefined();
  expect(await actions.run(linked, "git.fetch", {})).toBeUndefined();
  expect(actions.get(linked).message.snapshot().text).toBe("");

  window.dispatchEvent(
    new CustomEvent("kiteline:event", {
      detail: {
        type: "request.progress",
        deviceId: target.deviceId,
        id,
        phase: "queued",
        waitingFor: "git.pull",
      },
    }),
  );

  expect(actions.pending(linked)?.waitingFor).toBe("git.pull");

  window.dispatchEvent(
    new CustomEvent("kiteline:event", {
      detail: { type: "request.progress", deviceId: target.deviceId, id, phase: "running" },
    }),
  );

  expect(actions.pending(linked)?.waitingFor).toBeUndefined();

  expect(
    await actions.run(target, "git.stage", { expectedChanges: { other: "original" } }),
  ).toBeUndefined();

  expect(fetch).toHaveBeenCalledTimes(1);

  expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string)).toMatchObject({
    id,
    method: "git.commit",
    params: {
      workspaceId: "work",
      repoId: "repo",
      message: "keep this message",
      indexToken: "index",
    },
  });

  const error = { code: "io_error", message: "confirmation lost", details: { phase: "commit" } };

  finish(Response.json({ id, outcome: "unknown", error, result: { head: "observed" } }));
  const completion = await pending;

  expect(completion).toMatchObject({
    method: "git.commit",
    outcome: "unknown",
    error: { ...error, outcome: "unknown", result: { head: "observed" } },
  });

  expect(actions.get(target).message.snapshot().text).toBe("keep this message");

  expect(actions.get(target)).toMatchObject({
    request: undefined,
    completion,
  });

  actions.dismiss(target);

  expect(actions.get(target).message.snapshot().text).toBe("keep this message");

  expect(actions.get(target)).toMatchObject({
    completion: undefined,
  });
});

test.each(["failed", "partial"])(
  "%s replies return their own outcome and retain the original diagnostics",
  async (outcome) => {
    const diagnostics = {
      stdout: "first\nsecond",
      stderr: "problem\n",
      changedPaths: outcome === "partial" ? ["file"] : [],
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, options) => {
      const { id } = JSON.parse(options!.body as string);

      return Response.json({
        id,
        outcome,
        error: { code: "io_error", message: "problem", details: { phase: "stage" } },
        result: diagnostics,
      });
    });

    const actions: GitActions = new GitActions(new TabDrafts());
    const target = { deviceId: "d", workspaceId: "w", repoId: "repo", commonDir: "/repo/.git" };

    const completion: GitCompletion | undefined = await actions.run(target, "git.stage", {
      expectedChanges: { file: "original" },
    });

    expect(completion).toMatchObject({
      method: "git.stage",
      outcome,
      error: { outcome, result: diagnostics, details: { phase: "stage" } },
    });

    expect(actions.get(target)).toMatchObject({
      request: undefined,
      completion,
    });
  },
);

test("an HTTP error returns this write's error without inventing an outcome", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json(
      { error: { code: "invalid_argument", message: "Invalid branch name" } },
      { status: 400 },
    ),
  );

  const actions: GitActions = new GitActions(new TabDrafts());
  const target = { deviceId: "d", workspaceId: "w", repoId: "repo", commonDir: "/repo/.git" };

  const completion = await actions.run(target, "git.branch.create", {
    name: "bad",
    switch: true,
  });

  expect(completion).toMatchObject({
    method: "git.branch.create",
    outcome: undefined,
    error: { code: "invalid_argument", message: "Invalid branch name", outcome: undefined },
  });

  expect(actions.get(target)).toMatchObject({ request: undefined, completion });
});

test.each(["succeeded", "failed"] as const)(
  "a failed cancellation can be retried while the original write finishes as %s",
  async (outcome) => {
    let finish!: (response: Response) => void;

    const fetch = vi.spyOn(globalThis, "fetch").mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );

    fetch.mockResolvedValueOnce(
      Response.json(
        { error: { code: "io_error", message: "Cancellation failed" } },
        { status: 500 },
      ),
    );

    fetch.mockResolvedValueOnce(Response.json({ found: true }));
    const actions: GitActions = new GitActions(new TabDrafts());
    const target = { deviceId: "d", workspaceId: "w", repoId: "repo", commonDir: "/repo/.git" };

    const pending: Promise<GitCompletion | undefined> = actions.run(target, "git.stage", {
      expectedChanges: { file: "original" },
    });

    const id = actions.get(target).request!.id;

    await actions.cancel(target);

    expect(actions.get(target)).toMatchObject({
      request: {
        id,
        cancelling: false,
        cancelError: { message: "Cancellation failed", outcome: undefined },
      },
      completion: undefined,
    });

    const retry = actions.cancel(target);

    expect(actions.get(target).request?.cancelError).toBeUndefined();
    await retry;
    expect(fetch.mock.calls[2]![1]?.method).toBe("DELETE");
    expect(actions.get(target).request).toMatchObject({ id, cancelling: true });
    const error = { code: "io_error", message: "Final write failure" };

    finish(Response.json({ id, outcome, result: { changedPaths: ["file"] }, error }));
    const completion = await pending;

    expect(completion?.outcome).toBe(outcome);
    expect(actions.get(target).request).toBeUndefined();
    if (completion?.outcome === "succeeded") {
      expect(actions.get(target).completion).toBeUndefined();
      expect(completion.result).toEqual({ changedPaths: ["file"] });
      expect(completion.error).toBeUndefined();
    } else {
      expect(actions.get(target).completion).toEqual(completion);
      expect(completion?.error).toMatchObject({ message: "Final write failure", outcome });
    }
  },
);

test.each([false, true])(
  "a late cancellation error cannot change the completed or next write (next started: %s)",
  async (startNext) => {
    let finish!: (response: Response) => void;
    let finishCancel!: (response: Response) => void;
    let finishNext!: (response: Response) => void;

    vi.spyOn(globalThis, "fetch")
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finishCancel = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finishNext = resolve;
        }),
      );

    const actions: GitActions = new GitActions(new TabDrafts());
    const target = { deviceId: "d", workspaceId: "w", repoId: "repo", commonDir: "/repo/.git" };

    const pending: Promise<GitCompletion | undefined> = actions.run(target, "git.stage", {
      expectedChanges: { first: "original" },
    });

    const id = actions.get(target).request!.id;
    const cancelling = actions.cancel(target);

    finish(Response.json({ id, outcome: "succeeded", result: { changedPaths: ["first"] } }));
    const completed = await pending;
    let next: ReturnType<typeof actions.run> | undefined;

    if (startNext) {
      next = actions.run(target, "git.stage", { expectedChanges: { second: "original" } });
    }

    finishCancel(
      Response.json({ error: { code: "io_error", message: "Late cancellation" } }, { status: 500 }),
    );

    await cancelling;
    if (next) {
      const request = actions.get(target).request!;

      expect(request).toMatchObject({ cancelling: false });
      expect(request.id).not.toBe(id);
      expect(request.cancelError).toBeUndefined();
      expect(actions.get(target).completion).toBeUndefined();

      finishNext(
        Response.json({
          id: request.id,
          outcome: "succeeded",
          result: { changedPaths: ["second"] },
        }),
      );

      expect((await next)?.outcome).toBe("succeeded");
    } else {
      expect(completed?.outcome).toBe("succeeded");
      expect(actions.get(target)).toMatchObject({ request: undefined, completion: undefined });
    }
  },
);

test("dismissing completed feedback preserves the message and another repository", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, options) => {
    const { id } = JSON.parse(options!.body as string);

    return Response.json({
      id,
      outcome: "succeeded",
      result: { stdout: "fetched\n", stderr: "", truncated: false },
    });
  });

  const actions: GitActions = new GitActions(new TabDrafts());
  const first = { deviceId: "d", workspaceId: "w", repoId: "one", commonDir: "/one/.git" };
  const second = { ...first, repoId: "two", commonDir: "/two/.git" };

  actions.get(first).message.setText("first draft");
  actions.get(second).message.setText("second draft");
  await actions.run(first, "git.fetch", {});
  await actions.run(second, "git.fetch", {});
  actions.dismiss(first);

  expect(actions.get(first).message.snapshot().text).toBe("first draft");
  expect(actions.get(first).completion).toBeUndefined();

  expect(actions.get(second).message.snapshot().text).toBe("second draft");

  expect(actions.get(second)).toMatchObject({
    completion: {
      method: "git.fetch",
      outcome: "succeeded",
      result: { stdout: "fetched\n" },
    },
  });
});

test.each([false, true])(
  "a successful commit clears only the submitted message version (edited: %s)",
  async (edited) => {
    let finish!: (response: Response) => void;

    vi.spyOn(globalThis, "fetch").mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );

    const actions: GitActions = new GitActions(new TabDrafts());
    const first = { deviceId: "d", workspaceId: "w", repoId: "one", commonDir: "/one/.git" };
    const second = { ...first, repoId: "two", commonDir: "/two/.git" };

    actions.get(first).message.setText("submitted");

    const pending = actions.run(first, "git.commit", {
      message: "submitted",
      indexToken: "index",
    });

    const id = actions.get(first).request!.id;

    actions.get(second).message.setText("another repository");
    if (edited) {
      actions.get(first).message.setText("next commit");
    }

    finish(Response.json({ id, outcome: "succeeded", result: { commitOid: "a".repeat(40) } }));

    expect(await pending).toEqual({
      method: "git.commit",
      outcome: "succeeded",
      result: { commitOid: "a".repeat(40) },
    });

    expect(actions.get(first).message.snapshot().text).toBe(edited ? "next commit" : "");

    expect(actions.get(second).message.snapshot().text).toBe("another repository");

    expect(actions.get(second).request).toBeUndefined();
    expect(actions.get(second).completion).toBeUndefined();
  },
);

test.each(["erase", "commit"])(
  "a quota failure in a different repository cannot restore a message after %s",
  async (operation: string): Promise<void> => {
    const first: GitWriteTarget = {
      deviceId: "device",
      workspaceId: "shop",
      repoId: "products",
      commonDir: "/products/.git",
    };

    const second: GitTarget = { ...first, repoId: "shipping" };

    const submitted: { message: string; indexToken: string } = {
      message: "Add product",
      indexToken: "reviewed",
    };

    const drafts: TabDrafts = new TabDrafts();
    const actions: GitActions = new GitActions(drafts);

    actions.get(first).message.setText(submitted.message);
    actions.get(second).message.setText("Stored version");
    const stored: string | null = sessionStorage.getItem(composeDraftsKey);

    assert.isNotNull(stored);
    const quota: number = stored.length;
    const oversized: string = "x".repeat(quota + 1);
    const save: Storage["setItem"] = sessionStorage.setItem.bind(sessionStorage);

    vi.spyOn(sessionStorage, "setItem").mockImplementation((key: string, value: string): void => {
      if (value.length > quota) {
        throw new DOMException("No space", "QuotaExceededError");
      }

      save(key, value);
    });

    actions.get(second).message.setText(oversized);

    if (operation === "erase") {
      actions.get(first).message.setText("");
    } else {
      await serveRpc(
        (request: RpcRequest, response: ServerResponse): void => {
          succeed(response, request, { commitOid: "a".repeat(40) });
        },
        async (): Promise<void> => {
          expect((await actions.run(first, "git.commit", submitted))?.outcome).toBe("succeeded");
        },
      );
    }

    expect(actions.get(second).message.snapshot()).toMatchObject({
      text: oversized,
      storageError: true,
    });

    expect(actions.get(first).message.snapshot().storageError).toBe(false);
    expect(drafts.hasUnsavedText()).toBe(true);

    const restored: GitActions = new GitActions(new TabDrafts());

    expect(restored.get(first).message.snapshot().text).toBe("");
    expect(restored.get(second).message.snapshot().text).toBe("Stored version");
    actions.get(second).message.setText("Fits now");
    expect(drafts.hasUnsavedText()).toBe(false);
    expect(new TabDrafts().commitMessage(second).snapshot().text).toBe("Fits now");
  },
);

test("logout clears every kind of draft and a late commit cannot erase a new message", async (): Promise<void> => {
  const workspace: WorkspaceTarget = { deviceId: "device", workspaceId: "shop" };
  const terminal: ComposeTarget = { ...workspace, sessionId: "shipping" };

  const repository: GitWriteTarget = {
    ...workspace,
    repoId: "shipping",
    commonDir: "/shipping/.git",
  };

  const submitted: { message: string; indexToken: string } = {
    message: "Ship today",
    indexToken: "reviewed",
  };

  const previous: ComposeTarget & { text: string } = {
    ...terminal,
    text: "Existing terminal draft",
  };

  sessionStorage.setItem(composeDraftsKey, JSON.stringify([previous]));
  const drafts: TabDrafts = new TabDrafts();
  const actions: GitActions = new GitActions(drafts);

  drafts.review(workspace).setText("Review notes");
  actions.get(repository).message.setText(submitted.message);
  const restored: TabDrafts = new TabDrafts();

  expect(restored.hasDrafts()).toBe(true);
  expect(restored.get(terminal).snapshot().text).toBe(previous.text);
  expect(restored.review(workspace).snapshot().text).toBe("Review notes");
  expect(restored.commitMessage(repository).snapshot().text).toBe(submitted.message);

  const response: ReturnType<typeof deferred<Response>> = deferred<Response>();

  vi.spyOn(globalThis, "fetch").mockReturnValue(response.promise);

  const pending: ReturnType<GitActions["run"]> = actions.run(repository, "git.commit", submitted);
  const request: ReturnType<GitActions["get"]>["request"] = actions.get(repository).request;

  assert.isDefined(request);

  expect(drafts.clear()).toBe(true);
  actions.clear();
  expect(new TabDrafts().hasDrafts()).toBe(false);
  expect(drafts.get(terminal).snapshot().text).toBe("");
  expect(drafts.review(workspace).snapshot().text).toBe("");
  expect(actions.get(repository).message.snapshot().text).toBe("");

  actions.get(repository).message.setText("Next shipment");

  response.resolve(
    Response.json({ id: request.id, outcome: "succeeded", result: { commitOid: "a".repeat(40) } }),
  );

  expect((await pending)?.outcome).toBe("succeeded");
  expect(new TabDrafts().commitMessage(repository).snapshot().text).toBe("Next shipment");
  expect(actions.get(repository).completion).toBeUndefined();
});

test("clearing the last message reports a failed removal and keeps logout protection", (): void => {
  const drafts: TabDrafts = new TabDrafts();
  const actions: GitActions = new GitActions(drafts);
  const target: GitTarget = { deviceId: "device", workspaceId: "shop", repoId: "shipping" };

  actions.get(target).message.setText("Stored message");

  vi.spyOn(sessionStorage, "removeItem").mockImplementationOnce((): never => {
    throw new Error("Could not delete the saved draft");
  });

  actions.get(target).message.setText("");
  expect(actions.get(target).message.snapshot()).toEqual({ text: "", storageError: true });
  expect(drafts.hasUnsavedText()).toBe(true);
  expect(drafts.hasDrafts()).toBe(true);
  expect(new TabDrafts().commitMessage(target).snapshot().text).toBe("Stored message");
  expect(drafts.clear()).toBe(true);
  expect(new TabDrafts().hasDrafts()).toBe(false);
});
