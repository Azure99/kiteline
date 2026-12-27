import { windowsNative } from "@kiteline/shared/windows/native";
import { tmpdir } from "node:os";
import { afterEach, assert, expect, test, vi } from "vitest";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import { format, promisify } from "node:util";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  readlink,
  lstat,
  rm,
  symlink,
  chmod,
  stat,
  link,
  readdir,
  rename,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  AppError,
  OperationError,
  attachmentDirectoryName,
  limits,
  type FileItemResult,
  type FileSource,
  type CopyItem,
} from "@kiteline/shared/protocol";
import { type GitWrite, reserveGitWrite, withPublicationLock } from "../src/files/publish.js";
import { FileOperations } from "../src/files/operations.js";
import * as staging from "../src/files/temporary.js";
import { Files } from "../src/files/index.js";
import { MetadataStore } from "../src/metadata.js";
import { Directories } from "../src/files/directories.js";
import { testConfig } from "./support/config.js";
import { BinaryFiles, type UploadWrite } from "../src/files/upload.js";
import { TextFiles } from "../src/files/save.js";
import { FileChannels } from "../src/files/channels.js";
import * as renameFiles from "../src/files/rename.js";
import * as fileReads from "../src/files/read.js";
import type { AgentConfig } from "../src/config.js";
import { CursorBudget } from "../src/cursor-budget.js";

const exec = promisify(execFile);
const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function setup(changed: (workspaceId: string) => void = vi.fn()): Promise<{
  config: AgentConfig;
  metadata: MetadataStore;
  root: string;
  data: string;
  files: Files;
  binary: BinaryFiles;
  text: TextFiles;
  operations: FileOperations;
  selectSource(path: string): Promise<FileSource>;
  selectTransfer(path: string, targetPath: string): Promise<CopyItem[]>;
  id: string;
  run: (
    kind: "copy" | "move" | "delete",
    inputs: unknown,
    signal?: AbortSignal,
  ) => Promise<{ items: FileItemResult[] }>;
}> {
  const data = await mkdtemp(join(tmpdir(), "kiteline-file-operations-"));

  cleanups.push(() => rm(data, { recursive: true, force: true }));
  const root = join(data, "workspace");

  await mkdir(root);
  const config = testConfig(data);
  const metadata = new MetadataStore(config, () => {});
  const workspace = await metadata.add(root);
  const directories = new Directories(new CursorBudget());

  cleanups.push(() => directories.close());
  const operations = new FileOperations(metadata, changed);

  cleanups.push(() => operations.close());
  const files = new Files(metadata, directories, changed);

  async function selectSource(path: string): Promise<FileSource> {
    const { targetVersion } = await files.inspect(workspace.id, path);

    return { path, version: targetVersion };
  }

  return {
    config,
    metadata,
    root,
    data,
    files,
    selectSource,
    async selectTransfer(path, targetPath): Promise<CopyItem[]> {
      return [{ source: await selectSource(path), targetPath, collision: "error" }];
    },
    binary: new BinaryFiles(config, metadata),
    text: new TextFiles(config, metadata),
    operations,
    id: workspace.id,
    run: (
      kind: "copy" | "move" | "delete",
      inputs: unknown,
      signal = new AbortController().signal,
    ) => operations.run(kind, workspace.id, inputs, signal),
  };
}

function observeNextFile(observe: (file: staging.StagedFile) => void): void {
  const create = staging.createStagedFile;

  vi.spyOn(staging, "createStagedFile").mockImplementationOnce(async (...args) => {
    const file = await create(...args);

    observe(file);

    return file;
  });
}

async function channelServer(
  f: Awaited<ReturnType<typeof setup>>,
  notifyWritten: (workspaceId: string) => void = vi.fn(),
) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });

  await once(server, "listening");

  const channels = new FileChannels(
    f.text,
    f.binary,
    f.metadata,
    f.config,
    {
      deviceId: "test",
      deviceToken: "test",
      server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    },
    notifyWritten,
  );

  cleanups.push(async () => {
    await channels.close();
    for (const socket of server.clients) {
      socket.terminate();
    }

    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function connect(id: string, kind: string, params: Record<string, unknown>) {
    const incoming = once(server, "connection");

    channels.open(id, "test", kind, { workspaceId: f.id, ...params });
    const [socket] = (await incoming) as [WebSocket];
    const controls: Record<string, unknown>[] = [];
    const body: Buffer[] = [];
    const order: string[] = [];

    socket.on("message", (data, binary) => {
      if (binary) {
        body.push(data as Buffer);
        order.push("body");
      } else {
        const frame = JSON.parse(data.toString()) as Record<string, unknown>;

        controls.push(frame);
        order.push(String(frame.type));
      }
    });

    socket.on("close", () => order.push("close"));

    return { socket, controls, body, order, closed: once(socket, "close") };
  }

  return { channels, connect };
}

test("file channel sizes use the write owner's byte limit before creating temporary files", async () => {
  const f = await setup();

  f.config.limits.editorBytes = 4;
  f.config.limits.transferBytes = 8;
  const notifyWritten = vi.fn();
  const { channels, connect } = await channelServer(f, notifyWritten);

  for (const purpose of ["save", "upload"]) {
    const limit = purpose === "save" ? 4 : 8;

    for (const size of [limit, limit + 1, -1]) {
      const { socket } = await connect(`${purpose}-${size}`, "file.write", {
        workspaceId: f.id,
        path: "new-file",
        purpose,
        size,
        createOnly: true,
      });

      const [raw] = await once(socket, "message");
      const message = JSON.parse(raw.toString());

      if (size === limit) {
        expect(message.type).toBe("ready");
        expect(await readdir(f.root)).toHaveLength(1);
      } else {
        expect(message).toMatchObject({
          type: "error",
          code: size < 0 ? "invalid_argument" : "limit_exceeded",
        });

        expect(await readdir(f.root)).toEqual([]);
      }

      socket.close(1000);
      await expect.poll(() => channels.count).toBe(0);
      expect(await readdir(f.root)).toEqual([]);
      expect(notifyWritten).not.toHaveBeenCalled();
    }
  }
});

test.each(["save", "upload"])(
  "%s channels notify only after published or uncertain writes and before results",
  async (purpose) => {
    const f = await setup();
    const events: string[] = [];
    let target = "";

    const { channels, connect } = await channelServer(f, (workspaceId) => {
      expect(workspaceId).toBe(f.id);
      expect(readFileSync(join(f.root, target), "utf8")).toBe("data");
      events.push("changed");
    });

    for (const outcome of ["incomplete", "succeeded", "unknown"]) {
      events.length = 0;
      target = `${purpose}-${outcome}`;

      const { socket } = await connect(target, "file.write", {
        workspaceId: f.id,
        path: target,
        purpose,
        size: 4,
        createOnly: true,
      });

      const [ready] = await once(socket, "message");

      expect(JSON.parse(ready.toString()).type).toBe("ready");
      expect(events).toEqual([]);
      if (outcome === "unknown") {
        const renameEntry = renameFiles.renameEntry;

        vi.spyOn(renameFiles, "renameEntry").mockImplementationOnce(async (...args) => {
          await renameEntry(...args);
          throw new OperationError("io_error", "Publication completion is unconfirmed", "unknown");
        });
      }

      const result = once(socket, "message");

      socket.send(JSON.stringify({ type: "start" }));
      if (outcome !== "incomplete") {
        socket.send(Buffer.from("data"));
      }

      socket.send(JSON.stringify({ type: "end" }));
      const [raw] = await result;

      events.push("result");

      expect(JSON.parse(raw.toString())).toMatchObject({
        type: "result",
        reply: { outcome: outcome === "incomplete" ? "failed" : outcome },
      });

      expect(events).toEqual(outcome === "incomplete" ? ["result"] : ["changed", "result"]);
      await expect.poll(() => channels.count).toBe(0);
      expect((await readdir(f.root)).some((name) => name.startsWith(".kiteline-"))).toBe(false);
      if (outcome === "incomplete") {
        await expect(lstat(join(f.root, target))).rejects.toMatchObject({ code: "ENOENT" });
      }

      vi.restoreAllMocks();
    }
  },
);

function gate() {
  let resume!: () => void;

  const wait = new Promise<void>((resolve) => {
    resume = resolve;
  });

  return { wait, resume };
}

test("a notification failure after replacement closes the channel without a rejection", async (): Promise<void> => {
  const workspace = await setup();
  const path = "notes.txt";
  const target = join(workspace.root, path);
  const body: Buffer = Buffer.from("updated notes");

  await writeFile(target, "previous notes");
  const { targetVersion } = await workspace.files.inspect(workspace.id, path);

  const { connect } = await channelServer(workspace, (): never => {
    throw new Error("Could not notify the workspace");
  });

  const channel = await connect("replace", "file.write", {
    purpose: "upload",
    path,
    size: body.length,
    createOnly: false,
    expectedTargetVersion: targetVersion,
  });

  await expect.poll(() => channel.controls).toMatchObject([{ type: "ready" }]);
  channel.socket.send(JSON.stringify({ type: "start" }));
  channel.socket.send(body);
  channel.socket.send(JSON.stringify({ type: "end" }));
  await channel.closed;

  expect(await readFile(target)).toEqual(body);
  expect(channel.order).toEqual(["ready", "close"]);
});

test("an admitted replacement keeps its destination after disconnect until shutdown cancels it", async (): Promise<void> => {
  const workspace = await setup();
  const path = "notes.txt";
  const original: Buffer = Buffer.from("previous notes");
  const body: Buffer = Buffer.from("new notes");

  await writeFile(join(workspace.root, path), original);
  const { targetVersion } = await workspace.files.inspect(workspace.id, path);
  const { channels, connect } = await channelServer(workspace);
  const saving = gate();
  const publication = gate();
  const save = workspace.binary.save.bind(workspace.binary);

  vi.spyOn(workspace.binary, "save").mockImplementationOnce(
    async (item: UploadWrite, signal: AbortSignal): ReturnType<BinaryFiles["save"]> => {
      saving.resume();
      await publication.wait;

      return save(item, signal);
    },
  );

  const replacement = {
    purpose: "upload",
    path,
    size: body.length,
    createOnly: false,
    expectedTargetVersion: targetVersion,
  };

  try {
    const first = await connect("first", "file.write", replacement);

    await expect.poll(() => first.controls).toMatchObject([{ type: "ready" }]);
    first.socket.send(JSON.stringify({ type: "start" }));
    first.socket.send(body);
    first.socket.send(JSON.stringify({ type: "end" }));
    await saving.wait;
    const disconnected: Promise<void> = channels.close("disconnect");

    await first.closed;
    const second = await connect("second", "file.write", replacement);

    await second.closed;
    expect(second.controls).toMatchObject([{ type: "error", code: "busy" }]);
    const stopped: Promise<void> = channels.close();

    publication.resume();
    await Promise.all([disconnected, stopped]);
    expect(await readFile(join(workspace.root, path))).toEqual(original);
    expect(await readdir(workspace.root)).toEqual([path]);
  } finally {
    publication.resume();
  }
});

test.each(["cancel", "early start"])(
  "%s during file preparation retains capacity and cleans the late resource",
  async (ending) => {
    const f = await setup();

    f.config.limits.transfersPerDevice = 1;
    const { channels, connect } = await channelServer(f);
    const preparation = gate();
    const prepare = f.binary.prepare.bind(f.binary);
    let prepared = false;

    vi.spyOn(f.binary, "prepare").mockImplementationOnce(async (...args) => {
      const item = await prepare(...args);

      prepared = true;
      await preparation.wait;

      return item;
    });

    try {
      const pending = await connect("late", "file.write", {
        path: "late",
        purpose: "upload",
        size: 4,
        createOnly: true,
      });

      await expect.poll(() => prepared).toBe(true);
      expect(await readdir(f.root)).toHaveLength(1);
      if (ending === "cancel") {
        channels.cancel("late");
      } else {
        pending.socket.send(JSON.stringify({ type: "start" }));
      }

      const [code] = await pending.closed;

      if (ending === "early start") {
        expect(pending.controls).toMatchObject([{ type: "error", code: "invalid_argument" }]);
        expect(pending.order).toEqual(["error", "close"]);
        expect(code).toBe(1000);
      } else {
        expect(pending.controls).toEqual([]);
      }

      expect(channels.count).toBe(1);
      // Admission wins over malformed parameters while the late resource is still owned.
      const busy = await connect("busy", "file.write", {});

      expect((await busy.closed)[0]).toBe(1000);
      expect(busy.controls).toMatchObject([{ type: "error", code: "busy" }]);
      expect(await readdir(f.root)).toHaveLength(1);
      preparation.resume();
      await expect.poll(() => channels.count).toBe(0);
      expect(await readdir(f.root)).toEqual([]);

      const next = await connect("next", "file.write", {
        path: "next",
        purpose: "upload",
        size: 0,
        createOnly: true,
      });

      await expect.poll(() => next.controls).toMatchObject([{ type: "ready" }]);
    } finally {
      preparation.resume();
      await channels.close();
    }
  },
);

test("file channel cleanup waits for the writing frame and staged disposal before releasing capacity", async () => {
  const f = await setup();

  f.config.limits.transfersPerDevice = 1;
  const { channels, connect } = await channelServer(f);
  const writing = gate();
  const disposing = gate();
  let written = false;
  let disposalStarted = false;

  observeNextFile((file) => {
    const write = file.write.bind(file);

    vi.spyOn(file, "write").mockImplementationOnce(async (...args) => {
      await write(...args);
      written = true;
      await writing.wait;
    });

    const dispose = file.dispose.bind(file);

    vi.spyOn(file, "dispose").mockImplementationOnce(async () => {
      disposalStarted = true;
      await disposing.wait;
      await dispose();
    });
  });

  try {
    const pending = await connect("writing", "file.write", {
      path: "target",
      purpose: "upload",
      size: 4,
      createOnly: true,
    });

    await expect.poll(() => pending.controls).toMatchObject([{ type: "ready" }]);
    pending.socket.send(JSON.stringify({ type: "start" }));
    pending.socket.send(Buffer.from("data"));
    await expect.poll(() => written).toBe(true);
    channels.cancel("writing");
    await pending.closed;
    let closed = false;

    const closing = channels.close().then(() => {
      closed = true;
    });

    const busyWriting = await connect("busy-writing", "file.write", {});

    await busyWriting.closed;
    expect(busyWriting.controls).toMatchObject([{ type: "error", code: "busy" }]);
    expect(disposalStarted).toBe(false);
    expect(closed).toBe(false);
    expect(channels.count).toBe(1);
    writing.resume();
    await expect.poll(() => disposalStarted).toBe(true);
    const busyDisposing = await connect("busy-disposing", "file.write", {});

    await busyDisposing.closed;
    expect(busyDisposing.controls).toMatchObject([{ type: "error", code: "busy" }]);
    expect(closed).toBe(false);
    expect(channels.count).toBe(1);
    const [temporary] = await readdir(f.root);

    expect(await readFile(join(f.root, temporary!), "utf8")).toBe("data");
    disposing.resume();
    await closing;
    expect(channels.count).toBe(0);
    expect(await readdir(f.root)).toEqual([]);

    const next = await connect("next", "file.write", {
      path: "next",
      purpose: "upload",
      size: 0,
      createOnly: true,
    });

    await expect.poll(() => next.controls).toMatchObject([{ type: "ready" }]);
  } finally {
    writing.resume();
    disposing.resume();
    await channels.close();
  }
});

test.each(["excess body", "repeated start"])(
  "file channels send an error before graceful close for %s",
  async (violation) => {
    const f = await setup();
    const { channels, connect } = await channelServer(f);

    const peer = await connect("invalid", "file.write", {
      path: "target",
      purpose: "upload",
      size: 4,
      createOnly: true,
    });

    await expect.poll(() => peer.controls).toMatchObject([{ type: "ready" }]);
    peer.socket.send(JSON.stringify({ type: "start" }));

    peer.socket.send(
      violation === "excess body" ? Buffer.from("extra") : JSON.stringify({ type: "start" }),
    );

    expect((await peer.closed)[0]).toBe(1000);

    expect(peer.controls).toMatchObject([
      { type: "ready" },
      { type: "error", code: "invalid_argument" },
    ]);

    expect(peer.order).toEqual(["ready", "error", "close"]);
    await expect.poll(() => channels.count).toBe(0);
    expect(await readdir(f.root)).toEqual([]);
  },
);

test("file reads finish before their last body block is sent", async () => {
  const f = await setup();
  const body = Buffer.alloc(limits.dataChunkBytes * 2 + 3, 0x61);

  await writeFile(join(f.root, "source"), body);
  const { channels, connect } = await channelServer(f);
  const finishing = gate();
  let finished = false;
  const read = fileReads.readWorkspaceFile;

  vi.spyOn(fileReads, "readWorkspaceFile").mockImplementationOnce(async (...args) => {
    const resource = await read(...args);
    const finish = resource.finish.bind(resource);

    resource.finish = async () => {
      await finish();
      finished = true;
      await finishing.wait;
    };

    return resource;
  });

  try {
    const peer = await connect("read", "file.read", { path: "source", purpose: "download" });

    await expect.poll(() => peer.controls).toMatchObject([{ type: "ready" }]);
    peer.socket.send(JSON.stringify({ type: "start" }));
    await expect.poll(() => finished).toBe(true);
    await expect.poll(() => Buffer.concat(peer.body).length).toBeGreaterThan(0);
    expect(Buffer.concat(peer.body).length).toBeLessThan(body.length);
    finishing.resume();
    expect((await peer.closed)[0]).toBe(1000);
    expect(Buffer.concat(peer.body)).toEqual(body);
    await expect.poll(() => channels.count).toBe(0);
  } finally {
    finishing.resume();
    await channels.close();
  }
});

test("empty downloads close their actual handle before ready is sent", async () => {
  const f = await setup();
  const path = join(f.root, "empty");

  await writeFile(path, "");
  const { channels, connect } = await channelServer(f);
  const closing = gate();
  let closeStarted = false;
  const open = fs.open.bind(fs);

  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);

    if (args[0] === path) {
      const close = handle.close.bind(handle);

      vi.spyOn(handle, "close").mockImplementationOnce(async () => {
        closeStarted = true;
        await closing.wait;
        await close();
      });
    }

    return handle;
  });

  syncBuiltinESMExports();
  try {
    const peer = await connect("empty", "file.read", { path: "empty", purpose: "download" });

    await expect.poll(() => closeStarted).toBe(true);
    expect(peer.controls).toEqual([]);
    closing.resume();
    await expect.poll(() => peer.controls).toMatchObject([{ type: "ready", meta: { size: 0 } }]);
    peer.socket.send(JSON.stringify({ type: "start" }));
    expect((await peer.closed)[0]).toBe(1000);
    expect(peer.body).toEqual([]);
    await expect.poll(() => channels.count).toBe(0);
  } finally {
    closing.resume();
    await channels.close();
  }
});

test("cancel settles while cleanup waits for a real publication owner and later removes temporary files", async () => {
  const changed = vi.fn();
  const { root, id, operations, selectTransfer } = await setup(changed);

  await writeFile(join(root, "source"), Buffer.alloc(150000, 97));
  const controller = new AbortController();
  let release!: () => void;

  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  let owner: Promise<void> | undefined;

  observeNextFile((file) => {
    const write = file.write.bind(file);

    vi.spyOn(file, "write").mockImplementationOnce(async (...args) => {
      await write(...args);
      let entered!: () => void;

      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });

      owner = withPublicationLock(async () => {
        entered();
        await gate;
      });

      await ready;
      controller.abort(new AppError("cancelled", "Cancel copying"));
    });
  });

  try {
    await expect(
      operations.run("copy", id, await selectTransfer("source", "target"), controller.signal),
    ).rejects.toMatchObject({ outcome: "failed", code: "cancelled" });

    const pending = (await readdir(root)).filter((name) => name.startsWith(".kiteline-"));

    expect(pending).toHaveLength(1);
    expect((await stat(join(root, pending[0]!))).size).toBeGreaterThan(0);
    await expect(lstat(join(root, "target"))).rejects.toMatchObject({ code: "ENOENT" });
    let closed = false;

    void operations.close().then(() => {
      closed = true;
    });

    await Promise.resolve();
    expect(closed).toBe(false);
    expect(changed).not.toHaveBeenCalled();
  } finally {
    release();
    await owner;
    await operations.close();
  }

  expect(await readdir(root)).toEqual(["source"]);
  expect(changed).toHaveBeenCalledExactlyOnceWith(id);
});

test.each([1, 2])(
  "cancellation after confirmed publication uses business facts for %i selected items",
  async (count) => {
    const { root, id, operations, selectSource } = await setup();

    await writeFile(join(root, "source"), "confirmed");
    const controller = new AbortController();
    let release!: () => void;

    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    observeNextFile((file) => {
      const dispose = file.dispose.bind(file);

      vi.spyOn(file, "dispose").mockImplementationOnce(async () => {
        controller.abort(new AppError("cancelled", "Late cancellation"));
        await gate;
        await dispose();
      });
    });

    let snapshot: unknown;
    let captured: unknown;

    try {
      const source = await selectSource("source");

      const result = operations.run(
        "copy",
        id,
        Array.from({ length: count }, (_, i) => ({
          source,
          targetPath: `target${i}`,
          collision: "error",
        })),
        controller.signal,
      );

      snapshot = await result.catch((error: OperationError) => error.result);
      captured = structuredClone(snapshot);
      if (count === 1) {
        await expect(result).resolves.toMatchObject({ items: [{ outcome: "succeeded" }] });
      } else {
        await expect(result).rejects.toMatchObject({
          outcome: "partial",
          result: {
            items: [{ outcome: "succeeded" }, { outcome: "failed", error: { code: "cancelled" } }],
          },
        });
      }

      expect(await readFile(join(root, "target0"), "utf8")).toBe("confirmed");
    } finally {
      release();
      await operations.close();
    }

    expect(snapshot).toEqual(captured);
  },
);

test.each(["save", "cancel"])(
  "%s leaves a replacement at the temporary path untouched",
  async (action) => {
    const fixture = await setup();
    const { root } = fixture;
    const { connect, channels } = await channelServer(fixture);
    const body = Buffer.from("draft");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const moved = join(root, "moved");

    const { socket, controls, closed } = await connect("write", "file.write", {
      purpose: "save",
      path: "note",
      size: body.length,
      createOnly: true,
    });

    await expect.poll(() => controls).toMatchObject([{ type: "ready" }]);
    socket.send(JSON.stringify({ type: "start" }));
    socket.send(body);
    const [name] = await readdir(root);
    const temporary = join(root, name!);

    await expect.poll(() => readFile(temporary)).toEqual(body);
    await rename(temporary, moved);
    await writeFile(temporary, "replacement", { flag: "wx" });
    if (action === "save") {
      socket.send(JSON.stringify({ type: "end" }));
      await closed;

      expect(controls.at(-1)).toMatchObject({
        type: "result",
        reply: { outcome: "failed", error: { code: "conflict" } },
      });
    } else {
      channels.cancel("write");
      await closed;
    }

    await channels.close();
    await expect(lstat(join(root, "note"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(moved)).toEqual(body);
    expect(await readFile(temporary, "utf8")).toBe("replacement");
    const messages = logged.mock.calls.map((args) => format(...args));

    expect(messages.join("\n")).toContain(temporary);
  },
);

test("creating the attachment ignore file preserves a file that reuses the old name", async () => {
  const { binary, id } = await setup();
  const publish = renameFiles.renameEntry;
  let reusedPath: string | undefined;

  vi.spyOn(renameFiles, "renameEntry").mockImplementation(async (source, target, options) => {
    await publish(source, target, options);

    if (basename(target) === ".gitignore") {
      await writeFile(source, "unrelated", { flag: "wx" });
      reusedPath = source;
    }
  });

  const attachment = await binary.prepareAttachment(
    id,
    "report.txt",
    0,
    new AbortController().signal,
  );

  await attachment.temporary.dispose();
  assert.isDefined(reusedPath);
  expect(await readFile(reusedPath, "utf8")).toBe("unrelated");
});

async function expectReplacementPreserved({
  target,
  originalContent,
  create,
}: {
  target: string;
  originalContent: string;
  create: () => Promise<unknown>;
}): Promise<void> {
  const directory = dirname(target);
  const moved = join(directory, "moved");
  const open = fs.open;
  let reusedPath: string | undefined;

  vi.spyOn(fs, "open").mockImplementation(async (path, ...options) => {
    const handle = await open(path, ...options);

    if (typeof path === "string" && dirname(path) === directory) {
      await rename(path, moved);
      await writeFile(path, "unrelated", { flag: "wx" });
      reusedPath = path;
    }

    return handle;
  });

  syncBuiltinESMExports();
  await expect(create()).rejects.toMatchObject({ code: "conflict" });
  assert.isDefined(reusedPath);
  await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(moved, "utf8")).toBe(originalContent);
  expect(await readFile(reusedPath, "utf8")).toBe("unrelated");
}

test("a replacement cannot be published as the attachment ignore file", async () => {
  const { root, id, binary } = await setup();
  const signal = new AbortController().signal;

  await expectReplacementPreserved({
    target: join(await fs.realpath(root), attachmentDirectoryName, ".gitignore"),
    originalContent: "*\n",
    create: () => binary.prepareAttachment(id, "report.txt", 0, signal),
  });
});

test.skipIf(process.platform !== "win32")(
  "Windows rejects an empty file creation if its temporary file was replaced before verification",
  async () => {
    const { root, id, files } = await setup();
    const name = "notes.txt";

    await expectReplacementPreserved({
      target: join(await fs.realpath(root), name),
      originalContent: "",
      create: () => files.create(id, name, "file"),
    });
  },
);

test("file operations leave paused uploads alone, including hard links with a different name", async () => {
  const { root, id, files, run, binary, selectTransfer, selectSource } = await setup();
  const signal = new AbortController().signal;
  const first = Buffer.from("draft ");
  const last = Buffer.from("contents");
  const contents = Buffer.concat([first, last]);
  const createOnly = true;
  const expectedTargetVersion = undefined;

  await mkdir(join(root, "archive"));

  const upload = await binary.prepare(
    id,
    "archive/note",
    contents.length,
    createOnly,
    expectedTargetVersion,
    signal,
  );

  try {
    await upload.temporary.write(first, signal);
    const [name] = await readdir(join(root, "archive"));

    assert.isDefined(name);
    await link(join(root, "archive", name), join(root, "other-name"));

    await expect(
      files.rename(id, await selectSource(`archive/${name}`), "renamed", signal),
    ).rejects.toMatchObject({ code: "busy" });

    await expect(run("copy", await selectTransfer("other-name", "copy"))).rejects.toMatchObject({
      code: "busy",
      outcome: "failed",
    });

    await expect(run("copy", await selectTransfer("archive", "backup"))).rejects.toMatchObject({
      code: "busy",
      outcome: "partial",
    });

    expect(await readdir(join(root, "backup"))).toEqual([]);

    await expect(run("delete", [await selectSource("archive")])).rejects.toMatchObject({
      code: "busy",
      outcome: "failed",
    });

    await upload.temporary.write(last, signal);
    await binary.save(upload, signal);
  } finally {
    await upload.temporary.dispose();
  }

  expect(await readFile(join(root, "archive/note"))).toEqual(contents);
  await files.rename(id, await selectSource("archive/note"), "renamed", signal);
  expect(await readFile(join(root, "archive/renamed"))).toEqual(contents);

  await run("copy", await selectTransfer("other-name", "copy"));
  expect(await readFile(join(root, "copy"))).toEqual(contents);
});

test("upload can lose its access route without writing to a different target", async () => {
  const { root, id, files, binary, selectSource } = await setup();
  const signal = new AbortController().signal;

  await mkdir(join(root, "physical"));
  await symlink("physical", join(root, "route"));
  const upload = await binary.prepare(id, "route/result", 4, true, undefined, signal);

  try {
    await upload.temporary.write(Buffer.from("data"), signal);
    await files.rename(id, await selectSource("route"), "moved", signal);
    await expect(binary.save(upload, signal)).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(join(root, "route"));
    await expect(binary.save(upload, signal)).rejects.toMatchObject({ code: "conflict" });
    expect(await readdir(join(root, "route"))).toEqual([]);
  } finally {
    await upload.temporary.dispose();
  }

  expect(await readdir(join(root, "physical"))).toEqual([]);
});

test("copy preserves regular permissions and links; explicit replacement changes the link entry only", async () => {
  const { root, files, id, run, selectSource } = await setup();
  const contents = Buffer.from([0, 1, 255, 10]);
  const fileMode = 0o640;

  await mkdir(join(root, "source"));
  await mkdir(join(root, "target"));
  await writeFile(join(root, "source/a"), contents);
  await chmod(join(root, "source/a"), fileMode);
  await symlink("a", join(root, "source/link"));
  await symlink("missing", join(root, "source/dangling-link"));

  const copies: CopyItem[] = [];

  for (const name of ["a", "link", "dangling-link"]) {
    copies.push({
      source: await selectSource(`source/${name}`),
      targetPath: `target/${name}`,
      collision: "error",
    });
  }

  await expect(run("copy", copies)).resolves.toEqual({
    items: copies.map(({ source, targetPath }) => ({
      path: source.path,
      targetPath,
      outcome: "succeeded",
    })),
  });

  expect(await readFile(join(root, "target/a"))).toEqual(contents);
  if (process.platform !== "win32") {
    expect((await stat(join(root, "target/a"))).mode & 0o777).toBe(fileMode);
  }

  expect(await readlink(join(root, "target/link"))).toBe("a");
  expect(await readlink(join(root, "target/dangling-link"))).toBe("missing");
  await writeFile(join(root, "shared"), "keep");
  await symlink("shared", join(root, "config"));
  const inspection = await files.inspect(id, "config");

  await run("copy", [
    {
      source: await selectSource("source/a"),
      targetPath: "config",
      collision: "replace",
      expectedTargetVersion: inspection.targetVersion,
    },
  ]);

  expect((await lstat(join(root, "config"))).isFile()).toBe(true);
  expect(await readFile(join(root, "config"))).toEqual(contents);
  expect(await readFile(join(root, "shared"), "utf8")).toBe("keep");
});

test.each(["copy", "move"] as const)(
  "%s rejects directory collisions, descendants and hard links to the source file",
  async (kind) => {
    const { root, files, id, run, selectSource, selectTransfer } = await setup();

    await mkdir(join(root, "source"));
    await mkdir(join(root, "target"));

    await expect(run(kind, await selectTransfer("source", "target"))).rejects.toMatchObject({
      outcome: "failed",
      code: "conflict",
    });

    await expect(run(kind, await selectTransfer("source", "source/nested"))).rejects.toMatchObject({
      outcome: "failed",
      code: "invalid_argument",
    });

    await writeFile(join(root, "shared"), "keep");
    await link(join(root, "shared"), join(root, "hard-link"));

    await expect(
      run(kind, [
        {
          source: await selectSource("shared"),
          targetPath: "hard-link",
          collision: "replace",
          expectedTargetVersion: (await files.inspect(id, "hard-link")).targetVersion,
        },
      ]),
    ).rejects.toMatchObject({ outcome: "failed", code: "invalid_argument" });

    expect(await readFile(join(root, "shared"), "utf8")).toBe("keep");
    expect((await stat(join(root, "hard-link"))).ino).toBe((await stat(join(root, "shared"))).ino);
  },
);

test("deletion rejects a workspace ancestor reached through a parent link", async () => {
  const { data, root, run, selectSource } = await setup();

  await symlink(dirname(data), join(root, "parent"), "dir");
  await writeFile(join(root, "keep"), "original");
  const ancestor = await selectSource(`parent/${basename(data)}`);

  await expect(run("delete", [ancestor])).rejects.toMatchObject({
    outcome: "failed",
    code: "invalid_argument",
  });

  expect(await readFile(join(root, "keep"), "utf8")).toBe("original");
});

test.skipIf(process.platform === "win32")(
  "copy stops at a FIFO, drops temporary owner access and continues with the next item",
  async () => {
    const { root, run, selectTransfer } = await setup();
    const source = join(root, "source");
    const directoryMode = 0o500;

    await mkdir(source);
    await exec("mkfifo", [join(source, "events")]);
    await chmod(source, directoryMode);
    await writeFile(join(root, "note"), "review");

    cleanups.push(async () => {
      await chmod(source, 0o700);
      await chmod(join(root, "backup"), 0o700);
    });

    await expect(
      run("copy", [
        ...(await selectTransfer("source", "backup")),
        ...(await selectTransfer("note", "copy")),
      ]),
    ).rejects.toMatchObject({
      outcome: "partial",
      result: {
        items: [
          { path: "source", outcome: "partial", error: { code: "unsupported" } },
          { path: "note", outcome: "succeeded" },
        ],
      },
    });

    expect(await readdir(join(root, "backup"))).toEqual([]);
    expect((await stat(join(root, "backup"))).mode & 0o777).toBe(directoryMode);
    expect(await readFile(join(root, "copy"), "utf8")).toBe("review");
  },
);

test("stopping a directory copy between publications reports the partial directory and skips later items", async () => {
  const { root, operations, run, selectTransfer } = await setup();
  const controller = new AbortController();

  await mkdir(join(root, "archive"));
  await writeFile(join(root, "archive/note"), "review");
  await writeFile(join(root, "sibling"), "next");
  observeNextFile(() => controller.abort(new AppError("cancelled", "Stop before publishing")));

  await expect(
    run(
      "copy",
      [
        ...(await selectTransfer("archive", "backup")),
        ...(await selectTransfer("sibling", "later")),
      ],
      controller.signal,
    ),
  ).rejects.toMatchObject({
    outcome: "partial",
    result: {
      items: [
        { path: "archive", outcome: "partial", error: { code: "cancelled" } },
        { path: "sibling", outcome: "failed", error: { code: "cancelled" } },
      ],
    },
  });

  await operations.close();
  expect(await readdir(join(root, "backup"))).toEqual([]);
  expect((await readdir(root)).sort()).toEqual(["archive", "backup", "sibling"]);
});

test("copying a directory keeps its stable contents when a new log is written mid-copy", async (): Promise<void> => {
  const { root, run, selectTransfer } = await setup();
  const source = join(root, "archive");

  await mkdir(source);
  await writeFile(join(source, "note"), "draft");
  await writeFile(join(source, "settings"), "published settings");

  observeNextFile((file) => {
    const write = file.write.bind(file);

    vi.spyOn(file, "write").mockImplementationOnce(async (...args): Promise<void> => {
      await write(...args);
      await writeFile(join(source, "log"), "new event");
    });
  });

  const result = await run("copy", await selectTransfer("archive", "backup"));

  expect(result.items).toMatchObject([{ path: "archive", outcome: "succeeded" }]);
  expect(await readFile(join(root, "backup/note"), "utf8")).toBe("draft");
  expect(await readFile(join(root, "backup/settings"), "utf8")).toBe("published settings");
  expect(await readFile(join(source, "log"), "utf8")).toBe("new event");
});

test("a vanished directory entry does not interrupt copying stable files", async (): Promise<void> => {
  const { metadata, id, run, selectTransfer } = await setup();
  const root = metadata.workspace(id).path;
  const folder = join(root, "reports");
  const transient = join(folder, "pending");

  await mkdir(folder);
  await writeFile(transient, "temporary");
  await writeFile(join(folder, "summary"), "ready");
  const readInfo = fs.lstat.bind(fs);

  vi.spyOn(fs, "lstat").mockImplementation(async (path, options) => {
    if (path === transient) {
      await fs.unlink(transient);
    }

    return readInfo(path, options);
  });

  syncBuiltinESMExports();
  await run("copy", await selectTransfer("reports", "backup"));
  expect(await readdir(folder)).toEqual(["summary"]);
  expect(await readdir(join(root, "backup"))).toEqual(["summary"]);
  expect(await readFile(join(root, "backup/summary"), "utf8")).toBe("ready");
});

test("a replacement directory receives no temporary file while a child is being copied", async () => {
  const { metadata, id, run, selectTransfer } = await setup();
  const root = metadata.workspace(id).path;
  const source = join(root, "archive/note");
  const target = join(root, "backup");
  const replacement = join(root, "replacement");
  const previous = new Date("2026-06-01T12:00:00Z");

  await mkdir(dirname(source));
  await writeFile(source, "original");
  await mkdir(replacement);
  await writeFile(join(replacement, "keep"), "other content");

  const open = fs.open;

  vi.spyOn(fs, "open").mockImplementation(async (path, ...options) => {
    if (path === source) {
      await rename(target, join(root, "moved"));
      await rename(replacement, target);
      await fs.utimes(target, previous, previous);
    }

    return open(path, ...options);
  });

  syncBuiltinESMExports();

  await expect(run("copy", await selectTransfer("archive", "backup"))).rejects.toMatchObject({
    outcome: "partial",
    code: "conflict",
  });

  // Creating and then cleaning up a temporary file also changes the directory's mtime.
  expect((await stat(target)).mtimeMs).toBe(previous.getTime());
  expect(await readdir(target)).toEqual(["keep"]);
  expect(await readFile(join(target, "keep"), "utf8")).toBe("other content");
  expect(await readdir(join(root, "moved"))).toEqual([]);
});

test("a change to a file during copying prevents publication and leaves the new content intact", async () => {
  const { root, run, selectTransfer } = await setup();
  const source = join(root, "review");

  await writeFile(source, "merge");

  observeNextFile((file) => {
    const write = file.write.bind(file);

    vi.spyOn(file, "write").mockImplementationOnce(async (...args) => {
      await write(...args);
      await writeFile(source, "hold for review");
    });
  });

  await expect(run("copy", await selectTransfer("review", "backup"))).rejects.toMatchObject({
    outcome: "failed",
    code: "source_changed",
  });

  expect(await readFile(source, "utf8")).toBe("hold for review");
  expect(await readdir(root)).toEqual(["review"]);
});

test.each(["file", "directory"])(
  "same-filesystem %s moves retain the object and report one completion",
  async (kind) => {
    const { root, id, operations, selectTransfer } = await setup();
    const source = join(root, "source");

    if (kind === "directory") {
      await mkdir(source);
      await writeFile(join(source, "child"), "contents");
    } else {
      await writeFile(source, "contents");
    }

    const before = await lstat(source);
    const progress = vi.fn();
    const items = await selectTransfer("source", "target");

    await expect(
      operations.run("move", id, items, new AbortController().signal, { progress }),
    ).resolves.toMatchObject({
      items: [{ path: "source", targetPath: "target", outcome: "succeeded" }],
    });

    expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ completedItems: 1 }));
    await expect(lstat(source)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await lstat(join(root, "target"))).ino).toBe(before.ino);

    expect(
      await readFile(join(root, kind === "directory" ? "target/child" : "target"), "utf8"),
    ).toBe("contents");
  },
);

test.each(["write", "close"] as const)(
  "temporary %s failure cleans up before copying returns",
  async (method) => {
    const { root, run, selectTransfer } = await setup();

    await writeFile(join(root, "source"), "contents");

    observeNextFile((file) => {
      if (method === "write") {
        const write = file.write.bind(file);

        vi.spyOn(file, "write").mockImplementationOnce(async (...args) => {
          await write(...args);
          throw new AppError("io_error", "Write completion failed");
        });
      } else {
        const close = file.handle.close.bind(file.handle);

        vi.spyOn(file.handle, "close").mockImplementationOnce(async () => {
          await close();
          throw new AppError("io_error", "Close completion failed");
        });
      }
    });

    await expect(run("copy", await selectTransfer("source", "target"))).rejects.toMatchObject({
      outcome: "failed",
      code: "io_error",
      result: { items: [{ outcome: "failed", error: { code: "io_error" } }] },
    });

    expect(await readdir(root)).toEqual(["source"]);
  },
);

test("copy checks worktree occupancy before reading and again before publication", async (): Promise<void> => {
  const { root, run, selectTransfer } = await setup();
  const contents = Buffer.from("copied");

  await writeFile(join(root, "source"), contents);
  const transfer = await selectTransfer("source", "target");

  const write: GitWrite = {
    method: "git.pull",
    scope: "worktree",
  };

  const worktree = await fs.realpath(root);
  const blocked = { outcome: "failed", code: "busy", details: { waitingFor: "git.pull" } };
  const open = fs.open.bind(fs);
  const reads: number[] = [];
  let release = await withPublicationLock(async () => reserveGitWrite(worktree, write));

  vi.spyOn(fs, "open").mockImplementation(async (path, ...options) => {
    const file = await open(path, ...options);

    if (path === join(worktree, "source")) {
      const read = file.read.bind(file);

      vi.spyOn(file, "read").mockImplementationOnce(async (...args) => {
        const result = await read(...args);

        reads.push(result.bytesRead);
        release = await withPublicationLock(async () => reserveGitWrite(worktree, write));

        return result;
      });
    }

    return file;
  });

  syncBuiltinESMExports();

  try {
    await expect(run("copy", transfer)).rejects.toMatchObject(blocked);
    expect(reads).toEqual([]);
    release();

    await expect(run("copy", transfer)).rejects.toMatchObject(blocked);
    expect(reads).toEqual([contents.length]);
    expect(await readdir(root)).toEqual(["source"]);
  } finally {
    release();
  }
});

test.skipIf(process.platform === "win32")(
  "a missing save checks the actual side of dangling links and linked directories",
  async (): Promise<void> => {
    const { root, text, id } = await setup();
    const worktree = await fs.realpath(root);

    await mkdir(join(root, "project"));
    await mkdir(join(root, "outside"));
    await symlink("../outside/deleted", join(root, "project/outgoing"));
    await symlink("../project/deleted", join(root, "outside/incoming"));
    await symlink("../outside", join(root, "project/outdir"));
    await symlink("../project", join(root, "outside/indir"));
    await symlink("missing/../../project/deleted", join(root, "outside/unresolved"));
    await writeFile(join(root, "project/document"), "no longer a directory");

    const signal = new AbortController().signal;
    const createOnly = false;

    const prepare = (path: string): ReturnType<TextFiles["prepare"]> =>
      text.prepare(id, path, 0, createOnly, "before-removal", signal);

    const release = await withPublicationLock(async () =>
      reserveGitWrite(join(worktree, "project"), {
        method: "git.pull",
        scope: "worktree",
      }),
    );

    try {
      const blocked = { code: "busy", details: { waitingFor: "git.pull" } };

      await expect(prepare("project/outgoing")).rejects.toMatchObject({ code: "conflict" });
      await expect(prepare("project/outdir/gone/file")).rejects.toMatchObject({ code: "conflict" });
      await expect(prepare("outside/unresolved")).rejects.toMatchObject({ code: "conflict" });
      await expect(prepare("outside/incoming")).rejects.toMatchObject(blocked);
      await expect(prepare("outside/indir/document/file")).rejects.toMatchObject(blocked);
      await expect(prepare("outside/indir/gone/file")).rejects.toMatchObject(blocked);
    } finally {
      release();
    }
  },
);

test("copy rechecks a competing target after reading and retains it", async () => {
  const { root, run, selectTransfer } = await setup();

  await writeFile(join(root, "source"), "copied");

  observeNextFile((file) => {
    const close = file.handle.close.bind(file.handle);

    vi.spyOn(file.handle, "close").mockImplementationOnce(async () => {
      await close();
      await writeFile(join(root, "target"), "competitor", { flag: "wx" });
    });
  });

  await expect(run("copy", await selectTransfer("source", "target"))).rejects.toMatchObject({
    outcome: "failed",
    code: "conflict",
  });

  expect(await readFile(join(root, "target"), "utf8")).toBe("competitor");
  expect((await readdir(root)).sort()).toEqual(["source", "target"]);
});

test("a failed entry does not prevent copying or deleting selected siblings", async () => {
  const { root, data, run, selectSource } = await setup();

  await mkdir(join(root, "source"));
  await writeFile(join(root, "source/a"), "A");
  const blocked = join(root, "source/pipe");

  if (process.platform === "win32") {
    await writeFile(blocked, "locked");
    const native = windowsNative();
    // A native byte-range lock blocks reads, and its handle denies delete sharing.
    const handle = native.lock(blocked);

    cleanups.push(async () => native.closeHandle(handle));
  } else {
    await exec("mkfifo", [blocked]);
  }

  const blockedSource = await selectSource("source/pipe");
  const file = await selectSource("source/a");

  await expect(
    run("copy", [
      { source: blockedSource, targetPath: "blocked", collision: "error" },
      { source: file, targetPath: "copy", collision: "error" },
    ]),
  ).rejects.toMatchObject({
    outcome: "partial",
    result: { items: [{ outcome: "failed" }, { outcome: "succeeded" }] },
  });

  expect(await readFile(join(root, "copy"), "utf8")).toBe("A");
  await expect(lstat(join(root, "blocked"))).rejects.toMatchObject({ code: "ENOENT" });
  await writeFile(join(data, "outside"), "keep");
  await symlink(join(data, "outside"), join(root, "source/link"));

  await expect(
    run("delete", [blockedSource, file, await selectSource("source/link")]),
  ).rejects.toMatchObject({
    outcome: "partial",
    result: {
      items: [{ outcome: "failed" }, { outcome: "succeeded" }, { outcome: "succeeded" }],
    },
  });

  expect(await readFile(join(data, "outside"), "utf8")).toBe("keep");
  expect(await readdir(join(root, "source"))).toEqual(["pipe"]);
  const retained = await lstat(blocked);

  expect(process.platform === "win32" ? retained.isFile() : retained.isFIFO()).toBe(true);

  await expect(run("delete", [await selectSource(".")])).rejects.toMatchObject({
    outcome: "failed",
    code: "invalid_argument",
  });
});

test("deleting a directory preserves an empty replacement made during the workspace root check", async () => {
  const { metadata, id, selectSource, run } = await setup();
  const root = metadata.workspace(id).path;
  const folder = join(root, "project", "archive");
  const previous = join(root, "project", "previous");

  await mkdir(folder, { recursive: true });
  const selected = await selectSource("project/archive");
  const readStat = fs.stat.bind(fs);

  vi.spyOn(fs, "stat").mockImplementation(async (path, options) => {
    const info = await readStat(path, options);

    if (path === root) {
      await rename(folder, previous);
      await mkdir(folder);
    }

    return info;
  });

  syncBuiltinESMExports();
  await expect(run("delete", [selected])).rejects.toMatchObject({ code: "source_changed" });
  expect(await readdir(folder)).toEqual([]);
  expect(await readdir(previous)).toEqual([]);
});

test("cancelling during unlink leaves that result unconfirmed and stops the next deletion", async () => {
  const changed = vi.fn();
  const { root, operations, id, selectSource } = await setup(changed);
  const source = join(root, "first");

  await writeFile(source, "removed before cancellation");
  await writeFile(join(root, "next"), "keep");
  const items = [await selectSource("first"), await selectSource("next")];
  const unlink = fs.unlink.bind(fs);
  const removed = gate();
  const completion = gate();

  vi.spyOn(fs, "unlink").mockImplementationOnce(async (path) => {
    await unlink(path);
    removed.resume();
    await completion.wait;
  });

  syncBuiltinESMExports();
  const controller = new AbortController();

  try {
    const response = operations.run("delete", id, items, controller.signal);
    const rejected = response.catch((error: OperationError) => error);

    await removed.wait;
    controller.abort(new AppError("cancelled", "Cancel while unlink completion is held"));
    const error = await rejected;

    assert.instanceOf(error, OperationError);

    expect(error).toMatchObject({
      outcome: "unknown",
      result: {
        items: [
          { path: "first", outcome: "unknown" },
          { path: "next", outcome: "failed", error: { code: "cancelled" } },
        ],
      },
    });

    const snapshot = structuredClone(error.result);

    await expect(lstat(source)).rejects.toMatchObject({ code: "ENOENT" });
    let closed = false;

    void operations.close().then(() => {
      closed = true;
    });

    await Promise.resolve();
    expect(closed).toBe(false);
    expect(changed).not.toHaveBeenCalled();
    completion.resume();
    await operations.close();
    expect(changed).toHaveBeenCalledExactlyOnceWith(id);
    expect(error.result).toEqual(snapshot);
    expect(await readFile(join(root, "next"), "utf8")).toBe("keep");
  } finally {
    completion.resume();
    await operations.close();
  }
});

test.skipIf(process.platform !== "linux")(
  "moves require a direct rename and recursive deletion protects bind mounts and workspace roots",
  async (context) => {
    const { root, data, run, selectSource, selectTransfer, metadata, files, operations } =
      await setup();

    const disk = join(root, "disk");

    await mkdir(disk);
    try {
      await exec("mount", ["-t", "tmpfs", "-o", "size=1m", "tmpfs", disk]);
    } catch (error) {
      if (
        /permission denied|Operation not permitted|must be superuser to use mount/.test(
          String(error),
        )
      ) {
        context.skip("Mount permission (CAP_SYS_ADMIN) is required for the EXDEV fixture");
      }

      throw error;
    }

    cleanups.push(async () => {
      await exec("umount", [disk]);
      expect((await stat(disk)).dev).toBe((await stat(root)).dev);
    });

    expect((await stat(disk)).dev).not.toBe((await stat(root)).dev);

    const fileMode = 0o640;
    const directoryMode = 0o750;
    const rawTarget = Buffer.from([255]);

    await writeFile(join(disk, "source"), "cross-device");
    await symlink(rawTarget, join(disk, "link"));
    await mkdir(join(disk, "directory"));
    await chmod(join(disk, "directory"), directoryMode);
    await writeFile(join(disk, "directory/child"), "directory contents");
    await chmod(join(disk, "directory/child"), fileMode);
    await writeFile(join(root, "existing"), "old content");
    await writeFile(join(root, "sibling"), "move this file");

    const replacement: CopyItem = {
      source: await selectSource("disk/source"),
      targetPath: "existing",
      collision: "replace",
      expectedTargetVersion: (await selectSource("existing")).version,
    };

    const crossDevice = { outcome: "failed", error: { code: "cross_device" } };

    await expect(
      run("move", [
        ...(await selectTransfer("disk/source", "new")),
        replacement,
        ...(await selectTransfer("disk/link", "moved-link")),
        ...(await selectTransfer("disk/directory", "directory")),
        ...(await selectTransfer("sibling", "moved")),
      ]),
    ).rejects.toMatchObject({
      outcome: "partial",
      result: {
        items: [crossDevice, crossDevice, crossDevice, crossDevice, { outcome: "succeeded" }],
      },
    });

    expect(await readFile(join(disk, "source"), "utf8")).toBe("cross-device");
    expect(await readFile(join(root, "existing"), "utf8")).toBe("old content");
    expect(await readlink(join(disk, "link"), { encoding: "buffer" })).toEqual(rawTarget);
    expect(await readFile(join(disk, "directory/child"), "utf8")).toBe("directory contents");
    expect((await stat(join(disk, "directory"))).mode & 0o777).toBe(directoryMode);
    expect((await stat(join(disk, "directory/child"))).mode & 0o777).toBe(fileMode);
    expect(await readFile(join(root, "moved"), "utf8")).toBe("move this file");
    expect((await readdir(root)).sort()).toEqual(["disk", "existing", "moved"]);

    await run("copy", await selectTransfer("disk/directory/child", "copy"));
    expect(await readFile(join(root, "copy"), "utf8")).toBe("directory contents");
    expect((await stat(join(root, "copy"))).mode & 0o777).toBe(fileMode);
    expect(await readFile(join(disk, "directory/child"), "utf8")).toBe("directory contents");

    const outside = join(data, "archive/outside");
    const mounted = join(root, "project/data");

    await mkdir(outside, { recursive: true });
    await mkdir(mounted, { recursive: true });
    await exec("mount", ["--bind", outside, mounted]);
    cleanups.push(() => exec("umount", [mounted]));
    expect((await stat(mounted)).dev).toBe((await stat(root)).dev);

    const project = await selectSource("project");

    await writeFile(join(outside, "shared"), "keep");

    await expect(
      run("move", await selectTransfer("project/data/shared", "shared")),
    ).rejects.toMatchObject({ outcome: "failed", code: "cross_device" });

    await expect(
      run("move", await selectTransfer("project", "disk/project")),
    ).rejects.toMatchObject({ outcome: "failed", code: "cross_device" });

    await expect(run("delete", [project])).rejects.toMatchObject({
      outcome: "failed",
      code: "busy",
    });

    await run("copy", await selectTransfer("project", "backup"));
    expect(await readFile(join(root, "backup/data/shared"), "utf8")).toBe("keep");
    expect(await readFile(join(outside, "shared"), "utf8")).toBe("keep");
    expect(await readFile(join(mounted, "shared"), "utf8")).toBe("keep");
    await expect(lstat(join(root, "shared"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(join(disk, "project"))).rejects.toMatchObject({ code: "ENOENT" });

    // The original directory is also the workspace root, but its parent is outside the mount.
    const workspace = await metadata.add(mounted);

    await symlink(data, join(mounted, "parent"), "dir");
    const archive = "parent/archive";
    const { targetVersion } = await files.inspect(workspace.id, archive);
    const items = [{ path: archive, version: targetVersion }];

    await expect(
      operations.run("delete", workspace.id, items, new AbortController().signal),
    ).rejects.toMatchObject({ outcome: "failed", code: "invalid_argument" });

    expect(await readFile(join(mounted, "shared"), "utf8")).toBe("keep");
    expect(await readlink(join(mounted, "parent"))).toBe(data);
  },
);

// POSIX links can retain target bytes that Windows Unicode paths cannot represent.
test.skipIf(process.platform === "win32")("copy preserves raw-byte symlink targets", async () => {
  const { root, run, selectTransfer } = await setup();

  await symlink(Buffer.from([255]), join(root, "source"));
  await run("copy", await selectTransfer("source", "target"));
  expect(await readlink(join(root, "target"), { encoding: "buffer" })).toEqual(Buffer.from([255]));
});

test("losing control during a copy finishes the current directory but leaves the next selection untouched", async () => {
  const { root, id, operations, selectTransfer } = await setup();
  const connection = new AbortController();
  const execution = new AbortController();
  const source = join(root, "source");

  await mkdir(source);
  await writeFile(join(source, "first"), "alpha");
  await writeFile(join(source, "second"), "beta");
  await writeFile(join(root, "next"), "next");

  const items = [
    ...(await selectTransfer("source", "copy")),
    ...(await selectTransfer("next", "unstarted")),
  ];

  observeNextFile(() => connection.abort(new AppError("offline", "Control disconnected")));

  await expect(
    operations.run("copy", id, items, connection.signal, { runningSignal: execution.signal }),
  ).rejects.toMatchObject({
    outcome: "partial",
    result: {
      items: [
        { path: "source", outcome: "succeeded" },
        { path: "next", outcome: "failed", error: { code: "offline" } },
      ],
    },
  });

  expect(await readFile(join(root, "copy", "first"), "utf8")).toBe("alpha");
  expect(await readFile(join(root, "copy", "second"), "utf8")).toBe("beta");
  await expect(lstat(join(root, "unstarted"))).rejects.toMatchObject({ code: "ENOENT" });
});
