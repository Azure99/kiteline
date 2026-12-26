import { getEventListeners } from "node:events";
import { afterEach, expect, test, vi } from "vitest";
import type {
  Device,
  FileMeta,
  FileReadPurpose,
  KitelineError,
  Reply,
} from "@kiteline/shared/protocol";
import {
  readContent,
  readText,
  uploadFile,
  writeText,
  type DiskText,
  type FileTarget,
} from "../src/files/content";
import { readController, type ReadHandle, type ReadSnapshot } from "../src/lib/read-controller";
import { DraftStore, isDirty } from "../src/files/drafts";
import { ApiError } from "../src/lib/api";
import { emit } from "../src/lib/events";
import { deviceFilesResource } from "../src/files/read-resource";

const readers = new Set<ReadHandle>();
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

function transport(
  fileMeta = meta,
  recoveredWrite?: Reply,
): {
  transfer(index?: number): Promise<{
    id: string;
    purpose: FileReadPurpose;
    signal: AbortSignal;
    httpSignal?: AbortSignal;
    response: ReturnType<typeof deferred<Response>>;
  }>;
  fail(id: string, error?: KitelineError): void;
  expectReleased(id: string): void;
  expectCompleted(id: string): void;
  expectIdle(): void;
} {
  const browser = new EventTarget();

  vi.stubGlobal("window", browser);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));

  const channels: {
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
        id: `channel-${channels.length}`,
        purpose: params.purpose,
        signal: options.signal as AbortSignal,
        response: deferred<Response>(),
      };

      channels.push(read);

      return Response.json({
        channelId: read.id,
        meta: { ...fileMeta, targetPath: params.path },
      });
    }

    const read = channels.find((item) => path === `/api/channels/${item.id}/content`);

    if (read) {
      read.httpSignal = options!.signal as AbortSignal;

      return read.response.promise;
    }

    if (path === "/api/devices/device/requests/channel-0") {
      expect(options?.method ?? "GET").toBe("GET");
      expect(new URL(String(input), "http://local").searchParams.get("method")).toBe("file.write");

      return Response.json(
        recoveredWrite ?? {
          id: "channel-0",
          outcome: "unknown",
          error: { code: "io_error", message: "No operation result was received" },
        },
      );
    }

    expect(options?.method).toBe("DELETE");
    released.push(path.slice("/api/channels/".length));

    return Response.json({ found: true });
  });

  return {
    async transfer(index = 0) {
      await vi.waitFor(() => expect(channels[index]?.httpSignal).toBeDefined());

      return channels[index]!;
    },
    fail(id: string, error = diagnostic) {
      const read = channels.find((item) => item.id === id)!;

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

      expect(getEventListeners(channels.find((read) => read.id === id)!.signal, "abort")).toEqual(
        [],
      );
    },
    expectCompleted(id: string) {
      expect(released).not.toContain(id);

      expect(getEventListeners(channels.find((read) => read.id === id)!.signal, "abort")).toEqual(
        [],
      );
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
      onerror?: () => void;
      open(method: string, path: string) {
        expect(method).toBe("PUT");
        expect(path).toContain("/api/channels/channel-0/content");
      }

      getResponseHeader() {
        return null;
      }

      send(value: File) {
        expect(value).toBe(file);
        expect(this.responseType).toBe("json");
        loaded.resolve(() => (status === 0 ? this.onerror!() : this.onload!()));
      }
    },
  );

  return loaded.promise;
}

async function startWrite(
  purpose: "save" | "upload",
  reply: unknown,
  status = 200,
): Promise<{
  wire: ReturnType<typeof transport>;
  caller: AbortController;
  pending: Promise<unknown>;
  respond: () => void;
}> {
  const wire = transport();
  const caller = new AbortController();
  let pending: Promise<unknown>;
  let respond: () => void;

  if (purpose === "save") {
    pending = writeText(target, new TextEncoder().encode("next"), "base", caller.signal, vi.fn());
    const write = await wire.transfer();

    respond = () => write.response.resolve(Response.json(reply, { status }));
  } else {
    const file = new File(["payload"], "a.txt");
    const loaded = uploadResponse(file, reply, status);

    pending = uploadFile({
      destination: { purpose: "upload", target },
      file,
      signal: caller.signal,
      onProgress: vi.fn(),
      onReady: vi.fn(),
    });

    respond = await loaded;
  }

  return { wire, caller, pending, respond };
}

afterEach(() => {
  for (const reader of readers) {
    reader.detach();
  }

  readers.clear();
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
    const read = await wire.transfer();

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
  const read = await wire.transfer();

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

  const write = await wire.transfer();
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
])("a save response %s stays unknown after Check and retains later edits", async (_name, reply) => {
  const wire = transport({ ...meta, revision: "saved" });
  const store = new DraftStore();

  store.observeDevices([{ id: "device", editorBytes: 1024 } as Device]);
  const disk: DiskText = { target, meta, text: "base", raw: "base" };
  const draft = store.open({ ...target, deviceName: "Device", workspaceName: "Workspace" }, disk);

  store.update(draft, draft.state!.update({ changes: { from: 0, to: 4, insert: "next" } }).state);
  const saving = store.save(draft);
  const write = await wire.transfer();

  store.update(draft, draft.state!.update({ changes: { from: 4, insert: " later" } }).state);
  write.response.resolve(Response.json({ id: write.id, ...reply }));

  expect(await saving).toMatchObject({
    kind: "failed",
    error: { code: "io_error", outcome: "unknown" },
  });

  expect(draft.unknownSave).toEqual(target);
  expect(draft.baseText).toBe("base");
  expect(draft.revision).toBe("base");
  expect(draft.state!.doc.toString()).toBe("next later");

  const checking = store.check(draft);
  const read = await wire.transfer(1);

  read.response.resolve(new Response("next"));

  expect(await checking).toMatchObject({
    kind: "read",
    disk: { raw: "next" },
    unconfirmedSave: true,
  });

  expect(draft.unknownSave).toEqual(target);
  expect(draft.baseText).toBe("base");
  expect(draft.revision).toBe("base");
  expect(draft.state!.doc.toString()).toBe("next later");
  expect(isDirty(draft)).toBe(true);
  wire.expectCompleted(read.id);
  wire.expectIdle();
  store.clear();
});

test("a save without a revision reports an incomplete write result", async () => {
  const wire = transport();

  const pending = writeText(
    target,
    new TextEncoder().encode("next"),
    "base",
    new AbortController().signal,
    vi.fn(),
  );

  const rejected = expect(pending).rejects.toMatchObject({
    code: "io_error",
    outcome: "unknown",
    message: "The file write result is incomplete",
  });

  const write = await wire.transfer();

  write.response.resolve(
    Response.json({ outcome: "succeeded", result: { path: target.path, size: 4 } }),
  );

  await rejected;
  wire.expectIdle();
});

test("a recovered save without a revision never announces success", async () => {
  const wire = transport(meta, {
    id: "channel-0",
    outcome: "succeeded",
    result: { path: target.path, size: 4 },
  });

  const statuses: string[] = [];

  window.addEventListener("kiteline:write-result", (event) => statuses.push(event.detail.status));

  const pending = writeText(
    target,
    new TextEncoder().encode("next"),
    "base",
    new AbortController().signal,
    vi.fn(),
  );

  const write = await wire.transfer();

  write.response.reject(new TypeError("Connection lost"));
  await expect(pending).rejects.toMatchObject({ outcome: "unknown" });
  expect(statuses).toEqual(["checking", "unknown"]);
  wire.expectCompleted(write.id);
  wire.expectIdle();
});

test("a lost save connection is checked without cancelling the write", async () => {
  const wire = transport();

  const pending = writeText(
    target,
    new TextEncoder().encode("next"),
    "base",
    new AbortController().signal,
    () => {},
  );

  const rejected = expect(pending).rejects.toMatchObject({ code: "io_error", outcome: "unknown" });
  const write = await wire.transfer();

  write.response.reject(new TypeError("Connection lost"));
  await rejected;
  wire.expectCompleted(write.id);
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

  wire.expectReleased("channel-0");
  wire.expectIdle();
});

const incompleteReplies = [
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
] as const;

const writeDiagnostic = { code: "peer_storage_error", message: "", details: { path: target.path } };
const partialResult = { path: target.path, size: 2 };

const writeReplies = [
  ...incompleteReplies.map(([name, reply]) => ({
    name,
    reply,
    expected: {
      code: "io_error",
      outcome: "unknown",
      message: "The file write result is incomplete",
    },
  })),
  ...(["failed", "partial", "unknown"] as const).map((outcome) => ({
    name: `a complete ${outcome} diagnostic`,
    reply: { outcome, error: writeDiagnostic, result: partialResult },
    expected: { ...writeDiagnostic, outcome, result: partialResult },
  })),
];

test.each(
  (["save", "upload"] as const).flatMap((purpose) =>
    writeReplies.map((entry) => ({ purpose, ...entry })),
  ),
)("a $purpose with $name rejects as $expected.outcome", async ({ purpose, reply, expected }) => {
  const { wire, caller, pending, respond } = await startWrite(purpose, reply);
  const rejected = expect(pending).rejects.toMatchObject(expected);

  respond();
  await rejected;
  expect(caller.signal.aborted).toBe(false);
  wire.expectIdle();
});

test("a complete upload succeeds without a save revision or channel cancellation", async () => {
  const wire = transport();
  const file = new File(["payload"], "a.txt");
  const result = { path: target.path, size: file.size };
  const loaded = uploadResponse(file, { outcome: "succeeded", result });

  const pending = uploadFile({
    destination: { purpose: "upload", target },
    file,
    signal: new AbortController().signal,
    onProgress: vi.fn(),
    onReady: vi.fn(),
  });

  (await loaded)();
  expect(await pending).toEqual(result);
  wire.expectCompleted("channel-0");
  wire.expectIdle();
});

test.each(["save", "upload"] as const)(
  "a non-2xx %s rejection remains an HTTP error without a PUT outcome",
  async (purpose) => {
    const error = { ...diagnostic, code: "conflict" };
    const { wire, pending, respond } = await startWrite(purpose, { error }, 409);

    const rejected = expect(pending).rejects.toMatchObject({
      ...error,
      outcome: undefined,
      result: undefined,
    });

    respond();
    await rejected;
    wire.expectCompleted("channel-0");
    wire.expectIdle();
  },
);

test("a lost upload response reports the shared missing-result diagnostic", async () => {
  const wire = transport();
  const file = new File(["payload"], "a.txt");
  const loaded = uploadResponse(file, null, 0);

  const pending = uploadFile({
    destination: { purpose: "upload", target },
    file,
    signal: new AbortController().signal,
    onProgress: vi.fn(),
    onReady: vi.fn(),
  });

  const rejected = expect(pending).rejects.toMatchObject({
    code: "io_error",
    outcome: "unknown",
    message: "No operation result was received",
  });

  (await loaded)();
  await rejected;
  wire.expectCompleted("channel-0");
  wire.expectIdle();
});

test("an upload that succeeds after cancellation retains its success", async () => {
  const wire = transport();
  const file = new File(["payload"], "a.txt");
  const result = { path: target.path, size: file.size };
  const loaded = uploadResponse(file, { outcome: "succeeded", result });
  let cancel!: () => Promise<unknown>;

  const pending = uploadFile({
    destination: { purpose: "upload", target },
    file,
    signal: new AbortController().signal,
    onProgress: vi.fn(),
    onReady: (ready) => (cancel = ready),
  });

  const respond = await loaded;

  await cancel();
  respond();
  expect(await pending).toEqual(result);
  wire.expectIdle();
});

test.each([false, true])(
  "a missing upload channel stops the old batch unless cancellation=%s was requested",
  async (cancelled) => {
    const wire = transport();
    const file = new File(["payload"], "a.txt");
    const error = { code: "not_found", message: "Channel not found" };
    const loaded = uploadResponse(file, { error }, 404);
    let cancel!: () => Promise<unknown>;

    const pending = uploadFile({
      destination: { purpose: "upload", target },
      file,
      signal: new AbortController().signal,
      onProgress: vi.fn(),
      onReady: (ready) => (cancel = ready),
    });

    const rejected = expect(pending).rejects.toMatchObject({
      code: cancelled ? "cancelled" : "not_found",
      message: cancelled ? "Upload cancelled" : error.message,
      outcome: cancelled ? "failed" : "unknown",
      category: cancelled ? "response" : "connection",
    });

    const respond = await loaded;

    if (cancelled) {
      await cancel();
    }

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

    const read = await wire.transfer();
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
    if (body) {
      body.error(new DOMException("HTTP aborted", "AbortError"));
    } else {
      read.response.reject(new DOMException("HTTP aborted", "AbortError"));
    }
  },
);

test.each(["HTTP", "body"])(
  "%s failure settles without waiting for a later channel diagnostic",
  async (stage) => {
    const wire = transport();
    const caller = new AbortController();
    const pending = readContent(target, caller.signal);
    const read = await wire.transfer();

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
  const first = await wire.transfer();

  first.response.resolve(new Response(new Uint8Array([1, 2, 3, 4])));
  const image = await pending;

  expect(first.purpose).toBe("open");
  expect(image.kind).toBe("image");
  if (image.kind !== "image") {
    throw new Error("The image read must return a blob");
  }

  expect(image.value.blob.type).toBe("image/png");

  expect(new Uint8Array(await image.value.blob.arrayBuffer())).toEqual(
    new Uint8Array([1, 2, 3, 4]),
  );

  wire.expectCompleted(first.id);
  wire.expectIdle();

  const next = readText(target, new AbortController().signal);
  const second = await wire.transfer(1);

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
  const read = await wire.transfer();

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
  const read = await wire.transfer();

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
  const first = await wire.transfer();
  const moving = store.rename("a.txt", "b.txt", store.capture("device", "workspace", "a.txt"));

  expect(await checking).toEqual({ kind: "ignored" });
  expect(first.httpSignal!.aborted).toBe(true);
  wire.expectReleased(first.id);

  const second = await wire.transfer(1);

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

test.each(["bodyless-observe", "check", "observe", "move"] as const)(
  "the %s consumer receives the channel diagnostic without cancelling its caller",
  async (action) => {
    const wire = transport();
    const store = new DraftStore();

    store.observeDevices([{ id: "device", editorBytes: 1024 } as Device]);
    const disk: DiskText = { target, meta, text: "base", raw: "base" };

    const draft = store.open(
      { ...target, deviceName: "Device", workspaceName: "Workspace" },
      action === "bodyless-observe" ? undefined : disk,
    );

    let pending: Promise<unknown>;
    let observation: Promise<ReadSnapshot> | undefined;

    if (action === "move") {
      pending = store.rename("a.txt", "b.txt", store.capture("device", "workspace", "a.txt"));
    } else if (action === "observe" || action === "bodyless-observe") {
      const reader = readController.register({
        enabled: true,
        resource: deviceFilesResource(draft.deviceId),
        read: (io) => store.observe(draft, io),
      });

      readers.add(reader);

      observation = reader.idle().then(() => {
        const snapshot = reader.snapshot();

        reader.detach();
        readers.delete(reader);

        return snapshot;
      });

      pending = observation;
    } else {
      pending = store.check(draft);
    }

    const read = await wire.transfer();

    wire.fail(read.id);
    if (observation) {
      expect((await observation).error).toMatchObject({ ...diagnostic, outcome: "failed" });
      expect(draft.observationError).toBeUndefined();
    } else {
      await pending;
      const error = action === "move" ? draft.observationError : draft.error;

      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ ...diagnostic, outcome: "failed" });
    }

    expect(read.signal.aborted).toBe(false);
    expect(read.httpSignal!.aborted).toBe(true);
    wire.expectReleased(read.id);
    wire.expectIdle();
    read.response.reject(new DOMException("HTTP aborted", "AbortError"));
    store.clear();
  },
);
