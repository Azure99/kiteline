import { execFile, type PromiseWithChild } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { afterEach, expect, test, vi, type Mock } from "vitest";
import { existsSync } from "node:fs";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  rmdir,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { AppError, type RpcParams, type RpcResult } from "@kiteline/shared/protocol";
import { Agent } from "../src/agent.js";
import { LocalServer } from "../src/local.js";
import { withPublicationLock } from "../src/files/publish.js";
import { testConfig } from "./support/config.js";
import { listFileSource } from "./support/file-source.js";

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function setup(): Promise<{
  root: string;
  agent: Agent;
  id: string;
  changed: Mock<(workspaceId: string) => void>;
}> {
  const data = await mkdtemp(join(tmpdir(), "kiteline-files-rpc-"));

  cleanups.push(() => rm(data, { recursive: true, force: true }));
  const root = join(data, "workspace");

  await mkdir(root);

  const agent = new Agent(testConfig(data), {
    deviceId: "test",
    deviceToken: "test",
    server: "https://localhost",
  });

  cleanups.push(() => agent.close());
  const workspace = await agent.metadata.add(root);
  const changed = vi.spyOn(agent.watches, "notifyWritten").mockImplementation(() => {});

  return { root, agent, id: workspace.id, changed };
}

test("content search defaults to substrings and accepts only an optional boolean wholeWord", async () => {
  const { root, agent, id } = await setup();

  await writeFile(join(root, "fooBar.txt"), "fooBar foo FOO\n");
  const params = { workspaceId: id, mode: "content", query: "foo", includeIgnored: false };
  const signal = new AbortController().signal;

  for (const wholeWord of [undefined, false]) {
    expect(await agent.dispatch("files.search", { ...params, wholeWord }, signal)).toMatchObject({
      matches: [
        {
          ranges: [
            [0, 3],
            [7, 10],
          ],
        },
      ],
    });
  }

  expect(
    await agent.dispatch("files.search", { ...params, wholeWord: true }, signal),
  ).toMatchObject({
    matches: [{ ranges: [[7, 10]] }],
  });

  expect(
    await agent.dispatch("files.search", { ...params, mode: "name", wholeWord: true }, signal),
  ).toMatchObject({ matches: [{ path: "fooBar.txt" }] });

  for (const wholeWord of ["true", 1, null]) {
    await expect(
      agent.dispatch("files.search", { ...params, wholeWord }, signal),
    ).rejects.toMatchObject({ code: "invalid_argument" });
  }
});

test.each([
  { kind: "high", json: '"\\ud800"' },
  { kind: "low", json: '"\\udc00"' },
])("unpaired $kind surrogates cannot create, rename, or delete another entry", async ({ json }) => {
  const { root, agent, id } = await setup();
  const name: string = JSON.parse(json);
  const signal = new AbortController().signal;

  await expect(
    agent.dispatch("files.create", { workspaceId: id, path: name, kind: "file" }, signal),
  ).rejects.toMatchObject({ code: "invalid_argument" });

  expect(await readdir(root)).toEqual([]);

  await writeFile(join(root, "source"), "source contents");

  await expect(
    agent.dispatch(
      "files.rename",
      { workspaceId: id, source: await listFileSource(agent, id, "source"), newName: name },
      signal,
    ),
  ).rejects.toMatchObject({ code: "invalid_argument" });

  expect(await readFile(join(root, "source"), "utf8")).toBe("source contents");
  expect(existsSync(join(root, "\uFFFD"))).toBe(false);

  await expect(
    agent.dispatch("directories.mkdir", { absolutePath: join(root, name) }, signal),
  ).rejects.toMatchObject({ code: "invalid_argument" });

  expect(existsSync(join(root, "\uFFFD"))).toBe(false);

  await writeFile(join(root, "\uFFFD"), "valid replacement-character name");

  await expect(
    agent.dispatch(
      "files.delete",
      {
        workspaceId: id,
        items: [{ path: name, version: (await listFileSource(agent, id, "\uFFFD")).version }],
      },
      signal,
    ),
  ).rejects.toMatchObject({ code: "invalid_argument" });

  expect(await readFile(join(root, "\uFFFD"), "utf8")).toBe("valid replacement-character name");

  const parent = "nested-\uFFFD";

  await mkdir(join(root, parent));
  await writeFile(join(root, parent, "keep"), "nested contents");

  await expect(
    agent.dispatch(
      "files.create",
      { workspaceId: id, path: `nested-${name}/new`, kind: "file" },
      signal,
    ),
  ).rejects.toMatchObject({ code: "invalid_argument" });

  expect(await readdir(join(root, parent))).toEqual(["keep"]);
  expect(await readFile(join(root, parent, "keep"), "utf8")).toBe("nested contents");
});

test.each([
  { kind: "high", json: '"\\ud800"' },
  { kind: "low", json: '"\\udc00"' },
])("device path RPCs reject unpaired $kind surrogates in parent directories", async ({ json }) => {
  const { root, agent } = await setup();
  const parent = join(root, "nested-\uFFFD");

  await mkdir(parent);
  await writeFile(join(parent, "keep"), "nested contents");
  const invalidParent = join(root, `nested-${JSON.parse(json)}`);
  const metadata = structuredClone(agent.metadata.value);
  const signal = new AbortController().signal;

  await expect(
    agent.dispatch("directories.mkdir", { absolutePath: join(invalidParent, "new") }, signal),
  ).rejects.toMatchObject({ code: "invalid_argument" });

  await expect(
    agent.dispatch("directories.list", { absolutePath: invalidParent }, signal),
  ).rejects.toMatchObject({ code: "invalid_argument" });

  await expect(
    agent.dispatch("workspaces.add", { absolutePath: invalidParent }, signal),
  ).rejects.toMatchObject({ code: "invalid_argument" });

  expect(agent.metadata.value).toEqual(metadata);
  expect(await readdir(root)).toEqual(["nested-\uFFFD"]);
  expect(await readdir(parent)).toEqual(["keep"]);
  expect(await readFile(join(parent, "keep"), "utf8")).toBe("nested contents");
});

async function startWorkspaceCli(
  agent: Agent,
): Promise<(cwd: string, path?: string) => PromiseWithChild<{ stdout: string; stderr: string }>> {
  const local = new LocalServer(agent.config, agent.dispatch.bind(agent));

  await mkdir(agent.config.runDir);
  cleanups.push(() => local.close());
  await local.start();

  return (cwd: string, path?: string) => {
    const args = [resolve("packages/agent/dist/main.js"), "workspace", "add", "--json"];

    if (path !== undefined) {
      args.push(path);
    }

    return promisify(execFile)(process.execPath, args, {
      cwd,
      env: {
        ...process.env,
        KITELINE_AGENT_HOME: agent.config.dataDir,
        KITELINE_AGENT_RUN_DIR: agent.config.runDir,
      },
    });
  };
}

test.skipIf(process.platform === "win32")(
  "workspace add resolves a parent after following the directory link on the device",
  async () => {
    const { root, agent } = await setup();
    const project = join(root, "release", "project");

    await mkdir(join(root, "project"));
    await mkdir(join(root, "release", "build"), { recursive: true });
    await mkdir(project);
    await symlink("release/build", join(root, "current"));

    const registered = await agent.metadata.add(project, "Release");
    const addWorkspace = await startWorkspaceCli(agent);
    const relative = "current/../project";

    for (const path of [relative, `${root}/${relative}`]) {
      const { stdout } = await addWorkspace(root, path);

      expect(JSON.parse(stdout).result).toEqual(registered);
    }

    const command = addWorkspace(root, "missing/../project");
    const result = await command.catch((error) => error);

    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: "not_found" } });
  },
);

// This fixture needs a filesystem that allows raw non-UTF-8 names.
test.skipIf(process.platform !== "linux")(
  "a non-UTF-8 directory cannot register its U+FFFD neighbor as a workspace or task cwd",
  async () => {
    const { root, agent } = await setup();
    const rawDirectory = Buffer.concat([Buffer.from(root + "/"), Buffer.from([0xff])]);
    const alias = join(root, "active");
    const signal = new AbortController().signal;
    const metadata = structuredClone(agent.metadata.value);

    await mkdir(rawDirectory);
    await mkdir(join(root, "\uFFFD"));
    await symlink(rawDirectory, alias);

    await expect(
      agent.dispatch("workspaces.add", { absolutePath: alias }, signal),
    ).rejects.toMatchObject({ code: "unsupported" });

    await agent.schedules.load();

    const input = {
      name: "Report directory",
      command: "pwd",
      schedule: { kind: "cron", expression: "0 0 * * *" },
      cwd: alias,
    };

    await expect(
      agent.dispatch("tasks.create", { taskId: "report", input }, signal),
    ).rejects.toMatchObject({ code: "unsupported" });

    expect(agent.schedules.list().items).toEqual([]);

    const addWorkspace = await startWorkspaceCli(agent);
    const command = addWorkspace(alias);
    const result = await command.catch((error) => error);

    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: "unsupported" } });

    expect(agent.metadata.value).toEqual(metadata);
  },
);

test.each(["\uFFFD", "😀"])("file and directory RPCs preserve the legal name %s", async (name) => {
  const { root, agent, id } = await setup();
  const signal = new AbortController().signal;
  const source = `source-${name}`;

  expect(
    await agent.dispatch("files.create", { workspaceId: id, path: source, kind: "file" }, signal),
  ).toMatchObject({ name: source, path: source });

  await writeFile(join(root, source), "legal Unicode contents");

  expect(
    await agent.dispatch(
      "files.rename",
      { workspaceId: id, source: await listFileSource(agent, id, source), newName: name },
      signal,
    ),
  ).toEqual({ from: source, to: name });

  expect(
    await agent.dispatch("files.inspect", { workspaceId: id, path: name }, signal),
  ).toMatchObject({
    entry: { name, path: name },
  });

  expect(await agent.dispatch("files.list", { workspaceId: id, path: "." }, signal)).toMatchObject({
    entries: { items: [expect.objectContaining({ name, path: name })] },
  });

  expect(await readFile(join(root, name), "utf8")).toBe("legal Unicode contents");

  await agent.dispatch(
    "files.delete",
    { workspaceId: id, items: [await listFileSource(agent, id, name)] },
    signal,
  );

  expect(await readdir(root)).toEqual([]);

  const absolutePath = join(root, `directory-${name}`);

  expect(await agent.dispatch("directories.mkdir", { absolutePath }, signal)).toEqual({
    path: absolutePath,
  });

  expect(await readdir(root)).toEqual([`directory-${name}`]);
});

test.each(["files.create", "files.rename"])(
  "%s notifies after execution, excluding parameter and workspace rejections",
  async (method) => {
    const { root, agent, id, changed } = await setup();

    await writeFile(join(root, "source"), "contents");

    const params =
      method === "files.create"
        ? { workspaceId: id, path: "target", kind: "file" }
        : { workspaceId: id, source: await listFileSource(agent, id, "source"), newName: "target" };

    const signal = new AbortController().signal;
    let release!: () => void;

    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    let entered!: () => void;

    const held = new Promise<void>((resolve) => {
      entered = resolve;
    });

    const owner = withPublicationLock(async () => {
      entered();
      await gate;
    });

    await held;

    changed.mockImplementation(() => {
      expect(existsSync(join(root, "target"))).toBe(true);
      if (method === "files.rename") {
        expect(existsSync(join(root, "source"))).toBe(false);
      }
    });

    try {
      const response = agent.dispatch(method, params, signal);

      expect(changed).not.toHaveBeenCalled();
      expect(existsSync(join(root, "target"))).toBe(false);
      release();
      await owner;
      await response;
      expect(changed).toHaveBeenCalledExactlyOnceWith(id);

      expect(await readFile(join(root, "target"), "utf8")).toBe(
        method === "files.create" ? "" : "contents",
      );
    } finally {
      release();
      await owner;
    }

    changed.mockReset();

    await expect(
      agent.dispatch(method, { ...params, path: undefined, source: undefined }, signal),
    ).rejects.toMatchObject({ code: "invalid_argument" });

    const invalid = method === "files.create" ? { kind: "invalid" } : { newName: "bad/name" };

    await expect(agent.dispatch(method, { ...params, ...invalid }, signal)).rejects.toMatchObject({
      code: "invalid_argument",
    });

    await expect(
      agent.dispatch(method, { ...params, workspaceId: "missing" }, signal),
    ).rejects.toMatchObject({ code: "not_found" });

    expect(changed).not.toHaveBeenCalled();

    const sameName =
      method === "files.create"
        ? params
        : { ...params, source: await listFileSource(agent, id, "target") };

    await expect(agent.dispatch(method, sameName, signal)).rejects.toMatchObject({
      code: method === "files.create" ? "EEXIST" : "invalid_argument",
    });

    expect(changed).toHaveBeenCalledExactlyOnceWith(id);
  },
);

test("rejected bulk parameters do not notify completion", async () => {
  const { agent, id, changed } = await setup();
  const signal = new AbortController().signal;

  for (const method of ["files.copy", "files.move", "files.delete"]) {
    await expect(agent.dispatch(method, { workspaceId: id }, signal)).rejects.toMatchObject({
      code: "invalid_argument",
    });
  }

  expect(changed).not.toHaveBeenCalled();
});

test("cancelling as soon as deletion is queued preserves the reason and the selected file", async () => {
  const { root, agent, id } = await setup();
  const draft = join(root, "draft");

  await writeFile(draft, "keep");
  const items = [await listFileSource(agent, id, "draft")];
  const controller = new AbortController();
  const message = "Cancel the deletion";

  const deletion = agent.dispatch(
    "files.delete",
    { workspaceId: id, items },
    controller.signal,
    (progress) => {
      if (progress.phase === "queued") {
        controller.abort(new AppError("cancelled", message));
      }
    },
  );

  await expect(deletion).rejects.toMatchObject({
    outcome: "failed",
    code: "cancelled",
    message,
    result: {
      items: [{ path: "draft", outcome: "failed", error: { code: "cancelled", message } }],
    },
  });

  expect(await readFile(draft, "utf8")).toBe("keep");
});

test("deleting a stale selection leaves the replacement directory intact and deletes its selected sibling", async () => {
  const { root, agent, id } = await setup();
  const config = join(root, "config");

  await writeFile(config, "old");
  await mkdir(join(root, "empty"));

  const items = [
    await listFileSource(agent, id, "config"),
    await listFileSource(agent, id, "empty"),
  ];

  await rename(config, join(root, "previous"));
  await mkdir(config);
  await writeFile(join(config, "local.conf"), "new settings");

  await expect(
    agent.dispatch("files.delete", { workspaceId: id, items }, new AbortController().signal),
  ).rejects.toMatchObject({
    outcome: "partial",
    result: {
      items: [
        { path: "config", outcome: "failed", error: { code: "source_changed" } },
        { path: "empty", outcome: "succeeded" },
      ],
    },
  });

  expect(await readFile(join(config, "local.conf"), "utf8")).toBe("new settings");
  expect(await readdir(root)).not.toContain("empty");
});

test("replacing a listed file with the same size and modification time invalidates all four operations", async () => {
  const { root, agent, id } = await setup();
  const signal = new AbortController().signal;
  const staged = join(root, "staged");
  const incoming = join(root, "incoming");
  const modified = new Date("2026-06-01T12:00:00Z");

  await writeFile(staged, "rate=2");
  await writeFile(incoming, "rate=8");
  await writeFile(join(root, "live"), "rate=4");
  await utimes(staged, modified, modified);
  await utimes(incoming, modified, modified);
  const source = await listFileSource(agent, id, "staged");

  const target = await agent.dispatch("files.inspect", { workspaceId: id, path: "live" }, signal);

  await rename(incoming, staged);

  const transfer = {
    source,
    targetPath: "live",
    collision: "replace",
    expectedTargetVersion: target.targetVersion,
  };

  for (const method of ["files.copy", "files.move"]) {
    await expect(
      agent.dispatch(method, { workspaceId: id, items: [transfer] }, signal),
    ).rejects.toMatchObject({ code: "source_changed" });
  }

  await expect(
    agent.dispatch("files.rename", { workspaceId: id, source, newName: "archive" }, signal),
  ).rejects.toMatchObject({ code: "source_changed" });

  await expect(
    agent.dispatch("files.delete", { workspaceId: id, items: [source] }, signal),
  ).rejects.toMatchObject({ code: "source_changed" });

  expect(await readFile(staged, "utf8")).toBe("rate=8");
  expect(await readFile(join(root, "live"), "utf8")).toBe("rate=4");
});

test("swapping parent directories does not transfer a selection to another hard link", async () => {
  const { root, agent, id } = await setup();
  const active = join(root, "active");
  const incoming = join(root, "incoming");

  await mkdir(active);
  await mkdir(incoming);
  await writeFile(join(active, "config"), "shared settings");
  await link(join(active, "config"), join(incoming, "config"));
  const selected = await listFileSource(agent, id, "active/config");

  await rename(active, join(root, "previous"));
  await rename(incoming, active);

  await expect(
    agent.dispatch(
      "files.delete",
      { workspaceId: id, items: [selected] },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: "source_changed" });

  expect(await readFile(join(active, "config"), "utf8")).toBe("shared settings");
});

async function requestDeletionDuringWrite(
  agent: Agent,
  params: RpcParams<"files.delete">,
  write: () => Promise<void>,
): Promise<RpcResult<"files.delete">> {
  const { deletion } = await withPublicationLock(async () => {
    const deletion = agent.dispatch("files.delete", params, new AbortController().signal);

    await write();

    return { deletion };
  });

  return deletion;
}

test("a change before deletion leaves the selected directory intact and deletion continues with its sibling", async () => {
  const { root, agent, id } = await setup();
  const folder = join(root, "archive");
  const previous = new Date("2026-06-01T12:00:00Z");

  await mkdir(folder);
  await writeFile(join(folder, "draft"), "draft");
  await writeFile(join(root, "sibling"), "delete");
  await utimes(folder, previous, previous);
  const selected = await listFileSource(agent, id, "archive");
  const sibling = await listFileSource(agent, id, "sibling");
  const params = { workspaceId: id, items: [selected, sibling] };
  const added = join(folder, "local.conf");

  const deletion = requestDeletionDuringWrite(agent, params, () =>
    writeFile(added, "new settings"),
  );

  await expect(deletion).rejects.toMatchObject({
    outcome: "partial",
    result: {
      items: [
        {
          path: "archive",
          outcome: "failed",
          error: { code: "source_changed" },
        },
        { path: "sibling", outcome: "succeeded" },
      ],
    },
  });

  expect(await readFile(added, "utf8")).toBe("new settings");
  expect(await readFile(join(folder, "draft"), "utf8")).toBe("draft");
  expect(await readdir(root)).toEqual(["archive"]);
});

test("deleting an empty directory rechecks its metadata even without children", async () => {
  const { root, agent, id } = await setup();
  const folder = join(root, "empty");

  await mkdir(folder);
  const selected = await listFileSource(agent, id, "empty");
  const params = { workspaceId: id, items: [selected] };
  const modified = new Date("2026-06-01T12:00:00Z");

  const deletion = requestDeletionDuringWrite(agent, params, () =>
    utimes(folder, modified, modified),
  );

  await expect(deletion).rejects.toMatchObject({ code: "source_changed" });
  expect(await readdir(folder)).toEqual([]);
});

test.skipIf(process.platform === "win32")(
  "deleting an empty directory never unlinks the file that took its place",
  async () => {
    const { root, agent, id } = await setup();
    const folder = join(root, "archive");

    await mkdir(folder);
    const selected = await listFileSource(agent, id, "archive");
    const params = { workspaceId: id, items: [selected] };

    const deletion = requestDeletionDuringWrite(agent, params, async () => {
      await rmdir(folder);
      await writeFile(folder, "current draft");
    });

    await expect(deletion).rejects.toMatchObject({ code: "source_changed" });
    expect(await readFile(folder, "utf8")).toBe("current draft");
  },
);

test("copy and delete report one result per selection and preserve external link targets", async () => {
  const { root, agent, id } = await setup();

  await mkdir(join(root, "archive/notes/empty"), { recursive: true });
  await writeFile(join(root, "archive/notes/draft"), "draft");
  await symlink("../note", join(root, "archive/link"), "file");
  await writeFile(join(root, "note"), "review");

  const items = [
    {
      source: await listFileSource(agent, id, "archive"),
      targetPath: "backup",
      collision: "error",
    },
    {
      source: await listFileSource(agent, id, "note"),
      targetPath: "copy",
      collision: "error",
    },
  ];

  const signal = new AbortController().signal;
  const progress = vi.fn();

  await expect(
    agent.dispatch("files.copy", { workspaceId: id, items }, signal, progress),
  ).resolves.toMatchObject({
    items: [
      { path: "archive", targetPath: "backup", outcome: "succeeded" },
      { path: "note", targetPath: "copy", outcome: "succeeded" },
    ],
  });

  expect(progress).toHaveBeenCalledWith(
    expect.objectContaining({ currentPath: "note", completedItems: 1 }),
  );

  expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ completedItems: 2 }));
  expect(await readdir(join(root, "backup/notes/empty"))).toEqual([]);
  expect(await readFile(join(root, "backup/notes/draft"), "utf8")).toBe("draft");

  expect(await readlink(join(root, "backup/link"))).toBe(
    await readlink(join(root, "archive/link")),
  );

  expect(await readFile(join(root, "copy"), "utf8")).toBe("review");

  const removal = { workspaceId: id, items: [await listFileSource(agent, id, "archive")] };

  await expect(agent.dispatch("files.delete", removal, signal)).resolves.toMatchObject({
    items: [{ path: "archive", outcome: "succeeded" }],
  });

  expect((await readdir(root)).sort()).toEqual(["backup", "copy", "note"]);
  expect(await readFile(join(root, "note"), "utf8")).toBe("review");
});

test("deleting a selected directory includes later changes below its immediate children", async () => {
  const { root, agent, id } = await setup();
  const notes = join(root, "archive/notes");

  await mkdir(notes, { recursive: true });
  await writeFile(join(notes, "cost"), "approved");
  const items = [await listFileSource(agent, id, "archive")];

  await writeFile(join(notes, "cost"), "hold for review");
  await writeFile(join(notes, "quantity"), "corrected");

  await expect(
    agent.dispatch("files.delete", { workspaceId: id, items }, new AbortController().signal),
  ).resolves.toMatchObject({
    items: [{ path: "archive", outcome: "succeeded" }],
  });

  expect(await readdir(root)).toEqual([]);
});
