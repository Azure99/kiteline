import { getEventListeners } from "node:events";
import { afterEach, expect, test, vi } from "vitest";
import type { Device, FileMeta, FileReadPurpose, KitelineError } from "@kiteline/shared/protocol";
import {
  readContent,
  readText,
  uploadFile,
  writeText,
  type DiskText,
  type FileTarget,
} from "../src/files/content";
import { DraftStore, isDirty } from "../src/files/drafts";
import { ApiError } from "../src/lib/api";
import { emit } from "../src/lib/events";

const target: FileTarget = { deviceId: "device", workspaceId: "workspace", path: "a.txt" };
const meta: FileMeta = {
  size: 4,
  contentType: "text/plain",
  filename: "a.txt",
  targetPath: "a.txt",
  revision: "base",
  bom: false,
  lineEnding: "lf",
};
const diagnostic: KitelineError = {
  code: "io_error",
  message: "The source stopped while reading",
  details: { path: "a.txt" },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function transport(fileMeta = meta) {
  const browser = new EventTarget();
  vi.stubGlobal("window", browser);
  const reads: {
    id: string;
    purpose: FileReadPurpose;
    signal: AbortSignal;
    httpSignal?: AbortSignal;
    response: ReturnType<typeof deferred<Response>>;
  }[] = [];
  const released: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
    const path = new URL(String(input), "http://local").pathname;
    if (options?.method === "POST") {
      const { params } = JSON.parse(options.body as string);
      const read = {
        id: `read-${reads.length}`,
        purpose: params.purpose,
        signal: options.signal as AbortSignal,
        response: deferred<Response>(),
      };
      reads.push(read);
      return Response.json({
        channelId: read.id,
        meta: { ...fileMeta, targetPath: params.path },
      });
    }
    const read = reads.find((item) => path === `/api/channels/${item.id}/content`);
    if (read) {
      read.httpSignal = options!.signal as AbortSignal;
      return read.response.promise;
    }
    expect(options?.method).toBe("DELETE");
    released.push(path.slice("/api/channels/".length));
    return Response.json({ found: true });
  });
  return {
    async read(index = 0) {
      await vi.waitFor(() => expect(reads[index]?.httpSignal).toBeDefined());
      return reads[index]!;
    },
    fail(id: string, error = diagnostic) {
      const read = reads.find((item) => item.id === id)!;
      emit("kiteline:event", {
        type: "channel.failed",
        channelId: id,
        ...target,
        purpose: read.purpose,
        outcome: "failed",
        error,
      });
    },
    expectReleased(id: string) {
      expect(released.filter((value) => value === id)).toHaveLength(1);
      expect(getEventListeners(reads.find((read) => read.id === id)!.signal, "abort")).toEqual([]);
    },
    expectCompleted(id: string) {
      expect(released).not.toContain(id);
      expect(getEventListeners(reads.find((read) => read.id === id)!.signal, "abort")).toEqual([]);
    },
    expectIdle() {
      expect(getEventListeners(browser, "kiteline:event")).toEqual([]);
    },
  };
}

function uploadResponse(file: File, responseBody: unknown, status = 200) {
  const loaded = deferred<() => void>();
  vi.stubGlobal(
    "XMLHttpRequest",
    class {
      response = responseBody;
      responseType = "";
      status = status;
      upload = {};
      onload?: () => void;
      open(method: string, path: string) {
        expect(method).toBe("PUT");
        expect(path).toContain("/api/channels/read-0/content");
      }
      getResponseHeader() {
        return null;
      }
      send(value: File) {
        expect(value).toBe(file);
        expect(this.responseType).toBe("json");
        loaded.resolve(() => this.onload!());
      }
    },
  );
  return loaded.promise;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test.each(["text", "open"] as const)(
  "%s reads retain the original BOM and mixed line endings beside normalized editor text",
  async (purpose) => {
    const raw = "\uFEFFfirst\r\n中😀\rthird\n";
    const bytes = new TextEncoder().encode(raw);
    const fileMeta = { ...meta, size: bytes.length, bom: true, mixedLineEndings: true };
    const wire = transport(fileMeta);
    const signal = new AbortController().signal;
    const pending = purpose === "text" ? readText(target, signal) : readContent(target, signal);
    const read = await wire.read();
    expect(read.purpose).toBe(purpose);
    read.response.resolve(new Response(bytes));
    const result = await pending;
    const disk = "kind" in result ? result.value : result;
    expect(disk).toMatchObject({ raw, text: "first\n中😀\nthird\n", meta: fileMeta });
    wire.expectCompleted(read.id);
    wire.expectIdle();
  },
);

test.each(["", "base"])("a complete text response %j does not cancel its channel", async (text) => {
  const wire = transport({ ...meta, size: text.length });
  const pending = readText(target, new AbortController().signal);
  const read = await wire.read();
  read.response.resolve(new Response(text));
  expect(await pending).toMatchObject({ text, raw: text });
  wire.expectCompleted(read.id);
  wire.expectIdle();
});

test.each(["", "next"])("a successful save %j does not cancel its channel", async (text) => {
  const wire = transport({ ...meta, size: text.length });
  let prepared: string | undefined;
  const pending = writeText(
    target,
    new TextEncoder().encode(text),
    "base",
    new AbortController().signal,
    (path) => (prepared = path),
  );
  const write = await wire.read();
  const result = { path: target.path, size: text.length, revision: "saved" };
  write.response.resolve(Response.json({ id: write.id, outcome: "succeeded", result }));
  expect(await pending).toEqual(result);
  expect(prepared).toBe(target.path);
  wire.expectCompleted(write.id);
  wire.expectIdle();
});

test.each([
  ["without its revision", { outcome: "succeeded", result: { path: target.path, size: 4 } }],
  ["with an incomplete error", { outcome: "failed", error: {} }],
  ["without its outcome", { error: diagnostic }],
])("a save response %s stays unknown until Check and retains later edits", async (_name, reply) => {
  const wire = transport({ ...meta, revision: "saved" });
  const store = new DraftStore();
  store.observeDevices([{ id: "device", editorBytes: 1024 } as Device]);
  const disk: DiskText = { target, meta, text: "base", raw: "base" };
  const draft = store.open({ ...target, deviceName: "Device", workspaceName: "Workspace" }, disk);
  store.update(draft, draft.state!.update({ changes: { from: 0, to: 4, insert: "next" } }).state);
  const saving = store.save(draft);
  const write = await wire.read();
  store.update(draft, draft.state!.update({ changes: { from: 4, insert: " later" } }).state);
  write.response.resolve(Response.json({ id: write.id, ...reply }));

  expect(await saving).toMatchObject({
    kind: "failed",
    error: { code: "io_error", outcome: "unknown" },
  });
  expect(draft.unknownSave).toMatchObject({ target, raw: "next" });
  expect(draft.baseText).toBe("base");
  expect(draft.revision).toBe("base");
  expect(draft.state!.doc.toString()).toBe("next later");
  wire.expectReleased(write.id);

  const checking = store.check(draft);
  const read = await wire.read(1);
  read.response.resolve(new Response("next"));
  expect(await checking).toMatchObject({ kind: "confirmed-save", disk: { raw: "next" } });
  expect(draft.unknownSave).toBeUndefined();
  expect(draft.baseText).toBe("next");
  expect(draft.revision).toBe("saved");
  expect(draft.state!.doc.toString()).toBe("next later");
  expect(isDirty(draft)).toBe(true);
  wire.expectCompleted(read.id);
  wire.expectIdle();
  store.clear();
});

test.each(["failed", "partial", "unknown"])(
  "a %s save retains its diagnostic and result",
  async (outcome) => {
    const wire = transport();
    const caller = new AbortController();
    const pending = writeText(
      target,
      new TextEncoder().encode("next"),
      "base",
      caller.signal,
      () => {},
    );
    const result = { path: target.path, size: 2 };
    const rejected = expect(pending).rejects.toMatchObject({ ...diagnostic, outcome, result });
    const write = await wire.read();
    write.response.resolve(Response.json({ id: write.id, outcome, error: diagnostic, result }));
    await rejected;
    expect(caller.signal.aborted).toBe(false);
    wire.expectReleased(write.id);
    wire.expectIdle();
  },
);

test("a lost save response stays unknown and still cancels its channel", async () => {
  const wire = transport();
  const pending = writeText(
    target,
    new TextEncoder().encode("next"),
    "base",
    new AbortController().signal,
    () => {},
  );
  const rejected = expect(pending).rejects.toMatchObject({ code: "io_error", outcome: "unknown" });
  const write = await wire.read();
  write.response.resolve(new Response("incomplete JSON"));
  await rejected;
  wire.expectReleased(write.id);
  wire.expectIdle();
});

test("a failure after save preparation cancels the ready channel", async () => {
  const wire = transport();
  await expect(
    writeText(
      target,
      new TextEncoder().encode("next"),
      "base",
      new AbortController().signal,
      () => {
        throw new Error("Preparation failed");
      },
    ),
  ).rejects.toThrow("Preparation failed");
  wire.expectReleased("read-0");
  wire.expectIdle();
});

test.each([
  ["a non-object response", "controlled-native-response-string"],
  ["a null error", { error: null }],
  ["a missing success result", { outcome: "succeeded" }],
  ["a missing result path", { outcome: "succeeded", result: { size: 4 } }],
  ["a missing result size", { outcome: "succeeded", result: { path: target.path } }],
  [
    "a malformed succeeded result with an error",
    { outcome: "succeeded", result: { size: 4 }, error: diagnostic },
  ],
  ["an incomplete error", { outcome: "failed", error: {} }],
  ["a missing outcome", { error: diagnostic }],
  ["an unrecognized outcome", { outcome: "unexpected", error: diagnostic }],
])(
  "an upload with %s rejects as unconfirmed and releases the channel",
  async (_name, responseBody) => {
    const wire = transport();
    const caller = new AbortController();
    const file = new File(["payload"], "a.txt");
    const loaded = uploadResponse(file, responseBody);
    const pending = uploadFile(target, file, undefined, caller.signal, vi.fn(), vi.fn());
    const rejected = expect(pending).rejects.toMatchObject({
      code: "io_error",
      outcome: "unknown",
      message: "The upload result is unconfirmed",
    });

    expect(await loaded).not.toThrow();
    await rejected;

    wire.expectReleased("read-0");
    expect(caller.signal.aborted).toBe(false);
  },
);

test.each([200, 409])(
  "a complete HTTP %s upload succeeds without a save revision or channel cancellation",
  async (status) => {
    const wire = transport();
    const file = new File(["payload"], "a.txt");
    const result = { path: target.path, size: file.size };
    const loaded = uploadResponse(file, { outcome: "succeeded", result }, status);
    const pending = uploadFile(
      target,
      file,
      undefined,
      new AbortController().signal,
      vi.fn(),
      vi.fn(),
    );
    (await loaded)();
    expect(await pending).toEqual(result);
    wire.expectCompleted("read-0");
    wire.expectIdle();
  },
);

test.each(["failed", "partial", "unknown"])(
  "a %s upload retains its diagnostic, empty message and result",
  async (outcome) => {
    const wire = transport();
    const file = new File(["payload"], "a.txt");
    const error = { code: "peer_storage_error", message: "", details: { path: target.path } };
    const result = { path: target.path, size: 2 };
    const loaded = uploadResponse(file, { outcome, error, result });
    const pending = uploadFile(
      target,
      file,
      undefined,
      new AbortController().signal,
      vi.fn(),
      vi.fn(),
    );
    const rejected = expect(pending).rejects.toMatchObject({ ...error, outcome, result });
    (await loaded)();
    await rejected;
    wire.expectReleased("read-0");
    wire.expectIdle();
  },
);

test.each(["save", "upload"])(
  "a non-2xx %s rejection remains an HTTP error without a PUT outcome",
  async (purpose) => {
    const wire = transport();
    const caller = new AbortController();
    const error = { ...diagnostic, code: "conflict" };
    let pending: Promise<unknown>;
    let respond: () => void;
    if (purpose === "save") {
      pending = writeText(target, new TextEncoder().encode("next"), "base", caller.signal, vi.fn());
      const write = await wire.read();
      respond = () => write.response.resolve(Response.json({ error }, { status: 409 }));
    } else {
      const file = new File(["payload"], "a.txt");
      const loaded = uploadResponse(file, { error }, 409);
      pending = uploadFile(target, file, undefined, caller.signal, vi.fn(), vi.fn());
      respond = await loaded;
    }
    const rejected = expect(pending).rejects.toMatchObject({
      ...error,
      outcome: undefined,
      result: undefined,
    });
    respond();
    await rejected;
    wire.expectReleased("read-0");
    wire.expectIdle();
  },
);

test("a non-2xx upload retains an explicit partial outcome and result", async () => {
  const wire = transport();
  const file = new File(["payload"], "a.txt");
  const result = { path: target.path, size: 2 };
  const loaded = uploadResponse(file, { outcome: "partial", error: diagnostic, result }, 409);
  const pending = uploadFile(
    target,
    file,
    undefined,
    new AbortController().signal,
    vi.fn(),
    vi.fn(),
  );
  const rejected = expect(pending).rejects.toMatchObject({
    ...diagnostic,
    outcome: "partial",
    result,
  });
  (await loaded)();
  await rejected;
  wire.expectReleased("read-0");
  wire.expectIdle();
});

test("a non-2xx malformed succeeded upload retains its error and result", async () => {
  const wire = transport();
  const file = new File(["payload"], "a.txt");
  const result = { size: 2 };
  const loaded = uploadResponse(file, { outcome: "succeeded", error: diagnostic, result }, 409);
  const pending = uploadFile(
    target,
    file,
    undefined,
    new AbortController().signal,
    vi.fn(),
    vi.fn(),
  );
  const rejected = expect(pending).rejects.toMatchObject({
    ...diagnostic,
    outcome: "succeeded",
    result,
  });
  (await loaded)();
  await rejected;
  wire.expectReleased("read-0");
  wire.expectIdle();
});

test.each([false, true])(
  "an upload 404 after cancellation=%s keeps its classification",
  async (cancelled) => {
    const wire = transport();
    const file = new File(["payload"], "a.txt");
    const error = { code: "not_found", message: "Channel not found" };
    const loaded = uploadResponse(file, { error }, 404);
    let cancel!: () => Promise<unknown>;
    const pending = uploadFile(
      target,
      file,
      undefined,
      new AbortController().signal,
      vi.fn(),
      (ready) => (cancel = ready),
    );
    const rejected = expect(pending).rejects.toMatchObject({
      code: cancelled ? "cancelled" : "not_found",
      message: cancelled ? "Upload cancelled" : error.message,
      outcome: cancelled ? "failed" : undefined,
    });
    const respond = await loaded;
    if (cancelled) await cancel();
    respond();
    await rejected;
    wire.expectIdle();
  },
);

test.each(["GET", "body"])(
  "a channel failure ends a pending %s with its diagnostic and aborts only that HTTP read",
  async (stage) => {
    const wire = transport();
    const caller = new AbortController();
    const pending = readText(target, caller.signal);
    const rejected = expect(pending).rejects.toMatchObject({
      ...diagnostic,
      outcome: "failed",
    });
    const read = await wire.read();
    let body: ReadableStreamDefaultController<Uint8Array> | undefined;
    if (stage === "body") {
      const consumed = deferred<void>();
      read.response.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              body = controller;
              controller.enqueue(new TextEncoder().encode("ba"));
            },
            pull() {
              consumed.resolve();
            },
          }),
        ),
      );
      await consumed.promise;
    }
    wire.fail(read.id);
    await rejected;
    expect(await pending.catch((error: unknown) => error)).toBeInstanceOf(ApiError);
    expect(caller.signal.aborted).toBe(false);
    expect(read.httpSignal!.aborted).toBe(true);
    wire.expectReleased(read.id);
    wire.expectIdle();

    // The transport may reject after the diagnostic has already settled the read.
    if (body) body.error(new DOMException("HTTP aborted", "AbortError"));
    else read.response.reject(new DOMException("HTTP aborted", "AbortError"));
  },
);

test.each(["HTTP", "body"])(
  "%s failure settles without waiting for a later channel diagnostic",
  async (stage) => {
    const wire = transport();
    const caller = new AbortController();
    const pending = readContent(target, caller.signal);
    const read = await wire.read();
    const failure =
      stage === "HTTP"
        ? expect(pending).rejects.toMatchObject({
            code: "offline",
            message: "HTTP arrived first",
            outcome: undefined,
          })
        : expect(pending).rejects.toThrow("Body connection closed");
    if (stage === "HTTP") {
      read.response.resolve(
        Response.json(
          { error: { code: "offline", message: "HTTP arrived first" } },
          { status: 503 },
        ),
      );
    } else {
      read.response.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError("Body connection closed"));
            },
          }),
        ),
      );
    }
    await failure;
    wire.expectReleased(read.id);
    wire.expectIdle();
    wire.fail(read.id);
    caller.abort();
    expect(read.httpSignal!.aborted).toBe(false);
  },
);

test("a complete image stays successful and a late event cannot fail the next read", async () => {
  const wire = transport({ ...meta, contentType: "image/png" });
  const caller = new AbortController();
  const pending = readContent(target, caller.signal);
  const first = await wire.read();
  first.response.resolve(new Response(new Uint8Array([1, 2, 3, 4])));
  const image = await pending;
  expect(first.purpose).toBe("open");
  expect(image.kind).toBe("image");
  if (image.kind !== "image") throw new Error("The image read must return a blob");
  expect(image.value.blob.type).toBe("image/png");
  expect(new Uint8Array(await image.value.blob.arrayBuffer())).toEqual(
    new Uint8Array([1, 2, 3, 4]),
  );
  wire.expectCompleted(first.id);
  wire.expectIdle();

  const next = readText(target, new AbortController().signal);
  const second = await wire.read(1);
  wire.fail(first.id);
  caller.abort();
  expect(first.httpSignal!.aborted).toBe(false);
  expect(second.httpSignal!.aborted).toBe(false);
  second.response.resolve(new Response("next"));
  expect(await next).toMatchObject({ text: "next", target, meta: { revision: "base" } });
  expect(second.purpose).toBe("text");
  wire.expectCompleted(second.id);
  wire.expectIdle();
});

test("a completed short response still fails the content length check", async () => {
  const wire = transport();
  const pending = readText(target, new AbortController().signal);
  const rejected = expect(pending).rejects.toThrow("File transfer is incomplete");
  const read = await wire.read();
  read.response.resolve(new Response("ba"));
  await rejected;
  wire.expectReleased(read.id);
  wire.expectIdle();
});

test("caller cancellation ends a pending read as AbortError and releases its listeners", async () => {
  const wire = transport();
  const caller = new AbortController();
  const pending = readContent(target, caller.signal);
  const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
  const read = await wire.read();
  caller.abort();
  wire.fail(read.id);
  await rejected;
  expect(read.httpSignal!.aborted).toBe(true);
  wire.expectReleased(read.id);
  wire.expectIdle();
  read.response.reject(new DOMException("HTTP aborted", "AbortError"));
});

test("cancelling an old check isolates its late channel failure from the moved-source read", async () => {
  const wire = transport();
  const store = new DraftStore();
  store.observeDevices([{ id: "device", editorBytes: 1024 } as Device]);
  const disk: DiskText = { target, meta, text: "base", raw: "base" };
  const draft = store.open({ ...target, deviceName: "Device", workspaceName: "Workspace" }, disk);
  const checking = store.check(draft);
  const first = await wire.read();
  const moving = store.rename("a.txt", "b.txt", store.capture("device", "workspace", "a.txt"));
  expect(await checking).toEqual({ kind: "ignored" });
  expect(first.signal.aborted).toBe(true);
  expect(first.httpSignal!.aborted).toBe(true);
  wire.expectReleased(first.id);

  const second = await wire.read(1);
  wire.fail(first.id);
  first.response.reject(new DOMException("Old read cancelled", "AbortError"));
  expect(second.httpSignal!.aborted).toBe(false);
  second.response.resolve(new Response("base"));
  await moving;
  expect(draft.path).toBe("b.txt");
  expect(draft.error).toBeUndefined();
  expect(draft.observationError).toBeUndefined();
  wire.expectCompleted(second.id);
  wire.expectIdle();
  store.clear();
});

test.each(["load", "check", "observe", "move"] as const)(
  "the %s consumer receives the channel diagnostic without cancelling its caller",
  async (action) => {
    const wire = transport();
    const store = new DraftStore();
    store.observeDevices([{ id: "device", editorBytes: 1024 } as Device]);
    const disk: DiskText = { target, meta, text: "base", raw: "base" };
    const draft = store.open({ ...target, deviceName: "Device", workspaceName: "Workspace" }, disk);
    let pending: Promise<unknown>;
    if (action === "move") {
      pending = store.rename("a.txt", "b.txt", store.capture("device", "workspace", "a.txt"));
    } else if (action === "observe") {
      pending = store.observe(draft, new AbortController().signal);
    } else {
      pending = store[action](draft);
    }
    const read = await wire.read();
    wire.fail(read.id);
    await pending;
    expect(read.signal.aborted).toBe(false);
    expect(read.httpSignal!.aborted).toBe(true);
    const foreground = action === "load" || action === "check";
    const error = foreground ? draft.error : draft.observationError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ ...diagnostic, outcome: "failed" });
    wire.expectReleased(read.id);
    wire.expectIdle();
    read.response.reject(new DOMException("HTTP aborted", "AbortError"));
    store.clear();
  },
);
