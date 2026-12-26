import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  composeDraftsKey,
  ComposeDrafts,
  quoteTerminalSelection,
} from "../src/terminal/compose-drafts";
import { insertAttachments } from "../src/terminal/compose-files";
import { ApiError } from "../src/lib/api";

const target = { deviceId: "device", workspaceId: "workspace", sessionId: "session" };

function memoryStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  const values = new Map<string, string>();

  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

beforeEach(() => {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("sessionStorage", memoryStorage());
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function heldResponse() {
  let finish!: (response: Response) => void;

  const fetch = vi.spyOn(globalThis, "fetch").mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );

  return {
    fetch,
    succeed() {
      const { id } = JSON.parse(fetch.mock.calls[0]![1]!.body as string);

      finish(Response.json({ id, outcome: "succeeded", result: {} }));
    },
  };
}

test("draft text and caret belong to their device and terminal across view changes", () => {
  const drafts = new ComposeDrafts();
  const first = drafts.get(target);

  first.setText("first\n草稿", [6, 8]);
  drafts.get({ ...target, sessionId: "other" }).setText("second");
  drafts.get({ ...target, deviceId: "other" }).setText("third");

  const reopened = drafts.get({ ...target });

  expect(reopened.snapshot().text).toBe("first\n草稿");
  expect(reopened.selection).toEqual([6, 8]);
  expect(drafts.get({ ...target, sessionId: "other" }).snapshot().text).toBe("second");
  expect(drafts.get({ ...target, deviceId: "other" }).snapshot().text).toBe("third");
});

test("quoted selections append to their own terminal draft with a blank line and caret at the end", () => {
  const drafts = new ComposeDrafts();
  const draft = drafts.get(target);
  const other = drafts.get({ ...target, sessionId: "other" });

  draft.setText("Already written", [0, 7]);
  other.setText("Other terminal");

  draft.append(quoteTerminalSelection("  first line\r\n\nlast line  "));

  const expected = "Already written\n\n>   first line\n> \n> last line  ";

  expect(draft.snapshot()).toMatchObject({ text: expected, open: false });
  expect(draft.selection).toEqual([expected.length, expected.length]);
  expect(other.snapshot().text).toBe("Other terminal");
});

test.each(["", "existing", "existing\n", "existing\n\n"])(
  "appending a comment preserves the original draft %j and separates paragraphs",
  (original) => {
    const draft = new ComposeDrafts().get(target);

    draft.setText(original);
    draft.append("src/main.ts:2 (staged)\n+updated\n\nPlease check.");
    const prefix = original ? "existing\n\n" : "";

    expect(draft.snapshot().text).toBe(
      prefix + "src/main.ts:2 (staged)\n+updated\n\nPlease check.",
    );
  },
);

test.each([false, true])(
  "paste with enter=%s sends the original target and clears delivered text",
  async (enter) => {
    const { fetch, succeed } = heldResponse();
    const drafts = new ComposeDrafts();
    const draft = drafts.get(target);

    draft.setText("first\n第二行", [3, 5]);
    const sent = draft.send(enter ? "send" : "insert");

    const url = new URL(String(fetch.mock.calls[0]![0]), "https://kiteline.test");

    expect(url.pathname).toBe("/api/devices/device/rpc");

    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string)).toMatchObject({
      method: "sessions.send",
      params: {
        workspaceId: "workspace",
        sessionId: "session",
        input: { type: "paste", text: "first\n第二行", enter },
      },
    });

    succeed();
    expect(await sent).toBe(true);
    expect(draft.snapshot()).toMatchObject({ text: "", sending: false });
    expect(draft.selection).toEqual([0, 0]);
  },
);

test("a pending send survives resubscription, prevents duplicate sends and preserves later edits", async () => {
  const { fetch, succeed } = heldResponse();
  const drafts = new ComposeDrafts();
  const draft = drafts.get(target);

  draft.setText("delivered");
  const firstView = vi.fn();
  const unsubscribe = draft.subscribe(firstView);
  const sent = draft.send("send");

  expect(firstView).toHaveBeenCalled();
  expect(draft.snapshot().sending).toBe(true);
  unsubscribe();

  const reopened = drafts.get(target);
  const nextView = vi.fn();

  reopened.subscribe(nextView);
  expect(reopened.snapshot().sending).toBe(true);
  expect(await reopened.send("send")).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(1);

  reopened.setText("next input", [4, 4]);
  succeed();
  expect(await sent).toBe(true);
  expect(reopened.snapshot()).toMatchObject({ text: "next input", sending: false });
  expect(reopened.selection).toEqual([4, 4]);
  expect(nextView).toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("a send already started finishes after its last view unsubscribes", async () => {
  const { fetch, succeed } = heldResponse();
  const draft = new ComposeDrafts().get(target);

  draft.setText("already submitted", [3, 7]);
  const unsubscribe = draft.subscribe(vi.fn());
  const sent = draft.send("send");

  unsubscribe();
  expect(draft.snapshot().sending).toBe(true);

  succeed();
  expect(await sent).toBe(true);
  expect(draft.snapshot()).toMatchObject({ text: "", sending: false });
  expect(draft.selection).toEqual([0, 0]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test.each(["failed", "unknown"])(
  "a %s reply retains the draft and diagnostics without replay",
  async (outcome) => {
    const diagnostic = {
      code: "io_error",
      message: "Input was not confirmed",
      details: { pane: "p" },
    };

    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, options) => {
      const { id } = JSON.parse(options!.body as string);

      return Response.json({ id, outcome, error: diagnostic });
    });

    const drafts = new ComposeDrafts();
    const draft = drafts.get(target);

    draft.setText("keep this\n草稿", [4, 8]);

    expect(await draft.send("send")).toBe(false);
    const reopened = drafts.get(target);

    expect(reopened.snapshot()).toMatchObject({
      text: "keep this\n草稿",
      sending: false,
      error: { ...diagnostic, outcome },
    });

    expect(new ComposeDrafts().get(target).snapshot().text).toBe("keep this\n草稿");
    expect(reopened.snapshot().error).toBeInstanceOf(ApiError);
    expect(reopened.selection).toEqual([4, 8]);
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

test("a lost HTTP response keeps the paste as an unknown result", async () => {
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValueOnce(new TypeError("Connection lost"))
    .mockResolvedValueOnce(
      Response.json({ error: { code: "not_found", message: "No receipt" } }, { status: 404 }),
    );

  const drafts = new ComposeDrafts();
  const draft = drafts.get(target);

  draft.setText("check the program before resending");

  expect(await draft.send("insert")).toBe(false);

  expect(drafts.get(target).snapshot()).toMatchObject({
    text: "check the program before resending",
    sending: false,
    error: { code: "io_error", outcome: "unknown", message: "No operation result was received" },
  });

  expect(fetch).toHaveBeenCalledTimes(2);
  expect(String(fetch.mock.calls.at(-1)?.[0])).toContain("?method=sessions.send");
});

test("refresh restores text for each complete target without replaying a pending send", async () => {
  const { fetch, succeed } = heldResponse();
  const drafts = new ComposeDrafts();

  drafts.get(target).setText("pending 草稿", [10, 10]);
  drafts.get({ ...target, workspaceId: "other" }).setText("other workspace");
  const sent = drafts.get(target).send("send");

  const refreshed = new ComposeDrafts();

  expect(refreshed.get(target).snapshot()).toEqual({
    text: "pending 草稿",
    sending: false,
    open: false,
  });

  expect(refreshed.get({ ...target, workspaceId: "other" }).snapshot().text).toBe(
    "other workspace",
  );

  expect(fetch).toHaveBeenCalledTimes(1);

  expect(JSON.parse(sessionStorage.getItem(composeDraftsKey)!)).toEqual([
    { ...target, text: "pending 草稿" },
    { ...target, workspaceId: "other", text: "other workspace" },
  ]);

  succeed();
  await sent;
});

test("success removes only an unchanged sent prefix and moves the selection", async () => {
  const { succeed } = heldResponse();
  const draft = new ComposeDrafts().get(target);

  draft.setText("sent", [4, 4]);
  const sent = draft.send("send");

  draft.setText("sent new text", [6, 10]);
  succeed();
  expect(await sent).toBe(true);
  expect(draft.snapshot().text).toBe(" new text");
  expect(draft.selection).toEqual([2, 6]);
});

test("editing the sent prefix keeps the entire draft on success", async () => {
  const { succeed } = heldResponse();
  const draft = new ComposeDrafts().get(target);

  draft.setText("before after", [12, 12]);
  const sent = draft.send("send");

  draft.setText("before BETTER after", [13, 13]);
  succeed();
  expect(await sent).toBe(true);
  expect(draft.snapshot().text).toBe("before BETTER after");
  expect(draft.selection).toEqual([13, 13]);
});

test("logout clears drafts without late send replies changing a new draft", async () => {
  const { succeed } = heldResponse();
  const drafts = new ComposeDrafts();
  const old = drafts.get(target);

  old.setText("old");
  const sent = old.send("send");

  drafts.clear();
  expect(sessionStorage.getItem(composeDraftsKey)).toBeNull();
  const next = drafts.get(target);

  next.setText("new");
  succeed();
  expect(await sent).toBe(true);
  expect(next.snapshot().text).toBe("new");
  expect(new ComposeDrafts().get(target).snapshot().text).toBe("new");
});

test("storage read, write and clear failures are reported and preserve in-memory editing", () => {
  const unavailable = () => {
    throw new Error("storage unavailable");
  };

  const drafts = new ComposeDrafts({
    getItem: unavailable,
    setItem: unavailable,
    removeItem: unavailable,
  });

  const draft = drafts.get(target);

  draft.setText("keep in memory", [4, 4]);

  expect(drafts.get(target).snapshot()).toEqual({
    text: "keep in memory",
    storageError: true,
    sending: false,
    open: false,
  });

  expect(draft.selection).toEqual([4, 4]);
  expect(drafts.hasUnsavedText()).toBe(true);
  expect(drafts.clear()).toBe(false);
  expect(drafts.get(target).snapshot().text).toBe("");
});

test("a completed attachment batch appends while sending and survives the sent prefix removal", async () => {
  const { succeed } = heldResponse();
  const draft = new ComposeDrafts().get(target);

  draft.setOpen(true);
  draft.setText("sent", [1, 3]);
  const sent = draft.send("send");

  insertAttachments(draft, ["/work/a.png", "/work/b.png"]);
  expect(draft.snapshot().text).toBe("sent /work/a.png /work/b.png ");
  succeed();
  expect(await sent).toBe(true);
  expect(draft.snapshot().text).toBe(" /work/a.png /work/b.png ");
  expect(draft.selection).toEqual([25, 25]);
});

test("review text belongs to the workspace and inserts whole without replacing a selection", () => {
  const drafts = new ComposeDrafts();
  const review = drafts.review(target);

  review.setText("First thought");
  review.append("Next thought");
  expect(drafts.review({ ...target, deviceId: "other" }).snapshot().text).toBe("");
  expect(drafts.review({ ...target, workspaceId: "other" }).snapshot().text).toBe("");

  const restored = new ComposeDrafts();
  const expected = "First thought\n\nNext thought";
  const text = restored.review(target).snapshot().text;

  expect(text).toBe(expected);

  const compose = restored.get(target);
  const before = "Before";
  const after = "After";

  compose.setText(before + after, [0, before.length]);
  compose.insertReview(text, before.length);
  expect(compose.snapshot().text).toBe(before + expected + after);
  expect(new ComposeDrafts().review(target).snapshot().text).toBe(expected);
  expect(restored.clear()).toBe(true);
  expect(new ComposeDrafts().review(target).snapshot().text).toBe("");
});

test("an unsaved review survives a quota error without blocking other drafts", () => {
  const storage = memoryStorage();
  const drafts = new ComposeDrafts(storage);
  const review = drafts.review(target);

  review.setText("saved");

  vi.spyOn(storage, "setItem").mockImplementationOnce(() => {
    throw new DOMException("No space", "QuotaExceededError");
  });

  review.setText("updated");

  expect(review.snapshot()).toMatchObject({ text: "updated", storageError: true });
  expect(drafts.hasUnsavedText()).toBe(true);
  drafts.get(target).setText("another draft");

  const restored = new ComposeDrafts(storage);

  expect(restored.review(target).snapshot().text).toBe("saved");
  expect(restored.get(target).snapshot().text).toBe("another draft");

  review.setText("smaller");
  expect(drafts.hasUnsavedText()).toBe(false);
});

test("phone insert keeps the input seen before editing and requires another look after each conflict", async () => {
  const draft = new ComposeDrafts().get(target);
  const epoch = "ledger";
  let inputSeq = 0;
  let bracketed = false;
  const delivered: string[] = [];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, options) => {
    const { id, method, params } = JSON.parse(options!.body as string);

    if (method === "sessions.snapshot") {
      return Response.json({
        id,
        outcome: "succeeded",
        result: { reason: "full", input: { epoch, inputSeq } },
      });
    }

    expect(method).toBe("sessions.send");
    expect(params.input.enter).toBe(false);
    expect(params.input.requireBracketed).toBe(true);
    if (params.ifInput?.inputSeq !== inputSeq) {
      return Response.json({
        id,
        outcome: "failed",
        error: { code: "conflict", message: "New input" },
      });
    }

    if (!bracketed) {
      return Response.json({
        id,
        outcome: "failed",
        error: { code: "unsupported", message: "Bracketed paste is off" },
      });
    }

    delivered.push(params.input.text);

    return Response.json({ id, outcome: "succeeded", result: {} });
  });

  await draft.checkInput();
  const text = "one\ntwo";

  draft.setText(text);

  for (const newInput of [1, 2]) {
    inputSeq = newInput;
    expect(await draft.send("insertMobile")).toBe(false);
    expect(draft.snapshot()).toMatchObject({ text, insertBlocked: "newInput" });
    await draft.checkInput();
  }

  expect(await draft.send("insertMobile")).toBe(false);
  expect(draft.snapshot()).toMatchObject({ text, insertBlocked: "multiline" });
  expect(delivered).toEqual([]);
  bracketed = true;
  expect(await draft.send("insertMobile")).toBe(true);
  expect(delivered).toEqual([text]);
  expect(draft.snapshot().text).toBe("");
});

test("a failed input check allows editing but never sends an unchecked paste", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new TypeError("Offline"));
  const draft = new ComposeDrafts().get(target);

  await draft.checkInput();
  draft.setText("keep");
  expect(await draft.send("insertMobile")).toBe(false);
  expect(draft.snapshot()).toMatchObject({ text: "keep", insertBlocked: "unavailable" });
  expect(fetch).toHaveBeenCalledTimes(1);
});
