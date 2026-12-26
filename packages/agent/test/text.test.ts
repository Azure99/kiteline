import type { AgentConfig } from "../src/config.js";
import { tmpdir } from "node:os";
import { afterEach, expect, test, vi } from "vitest";
import { syncBuiltinESMExports } from "node:module";
import fs, {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  readdir,
  rename,
  utimes,
  symlink,
  readlink,
  rm,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import { MetadataStore } from "../src/metadata.js";
import { testConfig } from "./support/config.js";
import { gitRepoFixture } from "./support/git.js";
import { TextFiles, type TextWrite } from "../src/files/save.js";
import type { SavedFile } from "@kiteline/shared/protocol";
import { readWorkspaceFile } from "../src/files/read.js";
import { decodeText, encodeText } from "@kiteline/shared/protocol/text";

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function setup(): Promise<{
  root: string;
  id: string;
  files: TextFiles;
  signal: AbortSignal;
  config: AgentConfig;
}> {
  const data = await mkdtemp(join(tmpdir(), "kiteline-text-test-"));

  cleanups.push(() => rm(data, { recursive: true, force: true }));
  const root = join(data, "workspace");

  await mkdir(root);
  const config = testConfig(data);
  const metadata = new MetadataStore(config, () => {});
  const workspace = await metadata.add(root);
  const files = new TextFiles(config, metadata);
  const signal = new AbortController().signal;

  return { root, id: workspace.id, files, signal, config };
}

test("text revisions survive same-byte inode replacement and save follows links atomically", async () => {
  const { files, id, root, signal, config } = await setup();
  const original = Buffer.from("\uFEFFa\r\n中\r\n");

  await writeFile(join(root, "target"), original, { mode: 0o640 });
  await symlink("target", join(root, "link"));
  const first = await readWorkspaceFile(root, "link", "text", config.limits, signal);

  expect(first.meta).toMatchObject({
    bom: true,
    lineEnding: "crlf",
    mode: (await stat(join(root, "target"))).mode & 0o777,
    resolvedPath: join(root, "target"),
  });

  const { text, format } = decodeText(await first.read(0, first.meta.size));

  expect(Buffer.from(encodeText(text, format))).toEqual(original);
  await first.finish();
  await writeFile(join(root, "replacement"), original, { mode: 0o640 });
  await rename(join(root, "replacement"), join(root, "target"));
  const current = await readWorkspaceFile(root, "link", "text", config.limits, signal);

  expect(current.meta.revision).toBe(first.meta.revision);
  await current.finish();
  const bytes = Buffer.from(encodeText("edited\n", format));
  const write = await files.prepare(id, "link", bytes.length, false, first.meta.revision, signal);

  await write.temporary.write(bytes, signal);
  const saved = await files.save(write, signal);

  await write.temporary.dispose();
  expect(await readlink(join(root, "link"))).toBe("target");
  expect(await readFile(join(root, "target"))).toEqual(bytes);
  // Windows file permissions are governed by ACLs rather than POSIX mode bits.
  if (process.platform !== "win32") {
    expect((await stat(join(root, "target"))).mode & 0o777).toBe(0o640);
  }

  const after = await readWorkspaceFile(root, "link", "text", config.limits, signal);

  expect(after.meta.revision).toBe(saved.revision);
  await after.finish();
});

// Windows can prevent moving a directory while a file inside it is open.
test.skipIf(process.platform === "win32")(
  "a text read conflicts if another directory replaces the one containing the open file",
  async () => {
    const { root, signal, config } = await setup();
    const current = join(root, "current");
    const replacement = join(root, "replacement");
    const path = "current/config";
    const currentFile = join(root, path);
    const replacementFile = join(replacement, "config");
    const modified = new Date();

    await mkdir(current);
    await mkdir(replacement);
    await writeFile(currentFile, "color=blue");
    await writeFile(replacementFile, "color=pink");
    await utimes(currentFile, modified, modified);
    await utimes(replacementFile, modified, modified);

    const target = await fs.realpath(currentFile);
    const open = fs.open;

    const opening = vi.spyOn(fs, "open").mockImplementation(async (filename, ...options) => {
      const file = await open(filename, ...options);

      if (filename === target) {
        await rename(current, join(root, "previous"));
        await rename(replacement, current);
      }

      return file;
    });

    syncBuiltinESMExports();
    try {
      await expect(
        readWorkspaceFile(root, path, "text", config.limits, signal),
      ).rejects.toMatchObject({ code: "conflict" });
    } finally {
      opening.mockRestore();
      syncBuiltinESMExports();
    }
  },
);

test("a text save requires a fresh revision after replacing the containing directory", async () => {
  const { files, id, root, signal, config } = await setup();
  const folder = join(root, "pricing");
  const previous = join(root, "archive");
  const path = "pricing/rate";
  const current = join(root, path);
  const original = "standard";
  const changes = Buffer.from("express");
  const createOnly = false;

  await mkdir(folder);
  await writeFile(current, original);
  const opened = await readWorkspaceFile(root, path, "open", config.limits, signal);

  await opened.finish();
  await rename(folder, previous);
  await mkdir(folder);
  await writeFile(current, original);

  async function save(revision: string): Promise<SavedFile> {
    const write = await files.prepare(id, path, changes.length, createOnly, revision, signal);

    try {
      await write.temporary.write(changes, signal);

      return await files.save(write, signal);
    } finally {
      await write.temporary.dispose();
    }
  }

  await expect(save(opened.meta.revision!)).rejects.toMatchObject({ code: "conflict" });
  expect(await readFile(current, "utf8")).toBe(original);
  const reviewed = await readWorkspaceFile(root, path, "text", config.limits, signal);

  await reviewed.finish();
  expect(reviewed.meta.revision).not.toBe(opened.meta.revision);
  await writeFile(join(folder, "notes"), "another file");
  await save(reviewed.meta.revision!);
  expect(await readFile(current)).toEqual(changes);
  expect(await readFile(join(previous, "rate"), "utf8")).toBe(original);
});

// Windows can prevent moving a directory that contains the open temporary file.
test.skipIf(process.platform === "win32")(
  "saving conflicts if a different directory was in place during preparation",
  async () => {
    const { files, id, root, signal, config } = await setup();
    const current = join(root, "current");
    const original = join(root, "original");
    const other = join(root, "other");
    const path = "current/status";
    const edit = Buffer.from("approved");
    const createOnly = false;

    await mkdir(current);
    await writeFile(join(current, "status"), "pending");
    const opened = await readWorkspaceFile(root, path, "text", config.limits, signal);

    await opened.finish();
    await rename(current, original);
    await mkdir(current);
    await writeFile(join(current, "status"), "cancelled");

    const write = await files.prepare(
      id,
      path,
      edit.length,
      createOnly,
      opened.meta.revision,
      signal,
    );

    try {
      await write.temporary.write(edit, signal);
      await rename(current, other);
      await rename(original, current);
      await expect(files.save(write, signal)).rejects.toMatchObject({ code: "conflict" });
    } finally {
      await write.temporary.dispose();
    }

    expect(await readFile(join(current, "status"), "utf8")).toBe("pending");
    expect(await readFile(join(other, "status"), "utf8")).toBe("cancelled");
  },
);

// This fixture needs a filesystem that allows raw non-UTF-8 names.
test.skipIf(process.platform !== "linux")(
  "following a link to a non-UTF-8 directory cannot read or overwrite its U+FFFD neighbor",
  async () => {
    const { files, id, root, signal, config } = await setup();
    const rawDirectory = Buffer.concat([Buffer.from(root + "/"), Buffer.from([0xff])]);
    const neighbor = join(root, "\uFFFD");
    const link = join(root, "active");
    const path = "active/note";

    await mkdir(rawDirectory);
    await mkdir(neighbor);
    await writeFile(join(neighbor, "note"), "neighbor");
    await symlink(neighbor, link);
    const original = await readWorkspaceFile(root, path, "text", config.limits, signal);

    expect((await original.read(0, original.meta.size)).toString()).toBe("neighbor");
    await original.finish();
    const edit = Buffer.from("edit");
    const createOnly = false;
    const revision = original.meta.revision;
    const pending = await files.prepare(id, path, edit.length, createOnly, revision, signal);

    await pending.temporary.write(edit, signal);
    await rm(link);
    await symlink(rawDirectory, link);
    await writeFile(join(root, path), "original");
    await expect(files.save(pending, signal)).rejects.toMatchObject({ code: "unsupported" });
    await pending.temporary.dispose();

    await expect(
      readWorkspaceFile(root, path, "text", config.limits, signal),
    ).rejects.toMatchObject({
      code: "unsupported",
    });

    await expect(
      files.prepare(id, path, edit.length, createOnly, revision, signal),
    ).rejects.toMatchObject({ code: "unsupported" });

    expect(await readFile(join(root, path), "utf8")).toBe("original");
    expect(await readFile(join(neighbor, "note"), "utf8")).toBe("neighbor");
  },
);

test("late saves conflict after content changes or rename and never recreate the old target", async () => {
  const { files, id, root, signal, config } = await setup();

  await writeFile(join(root, "a"), "old");
  const before = await readWorkspaceFile(root, "a", "text", config.limits, signal);

  await before.finish();
  const write = await files.prepare(id, "a", 3, false, before.meta.revision, signal);

  await write.temporary.write(Buffer.from("new"), signal);
  await writeFile(join(root, "a"), "external");
  await expect(files.save(write, signal)).rejects.toMatchObject({ code: "conflict" });
  await write.temporary.dispose();
  expect(await readFile(join(root, "a"), "utf8")).toBe("external");
  const next = await files.prepare(id, "a", 3, false, before.meta.revision, signal);

  await next.temporary.write(Buffer.from("new"), signal);
  await rename(join(root, "a"), join(root, "renamed"));
  await expect(files.save(next, signal)).rejects.toMatchObject({ code: "conflict" });
  await next.temporary.dispose();
  await expect(stat(join(root, "a"))).rejects.toMatchObject({ code: "ENOENT" });
  expect((await readdir(root)).filter((name) => name.startsWith(".kiteline-"))).toEqual([]);
});

test("buffered text survives later disk changes, rejects non-text and enforces encoded capacity", async () => {
  const { root, signal, config } = await setup();

  await writeFile(join(root, "a"), "first");
  const read = await readWorkspaceFile(root, "a", "text", config.limits, signal);

  await writeFile(join(root, "a"), "later content");
  expect((await read.read(0, read.meta.size)).toString()).toBe("first");
  await read.finish();
  await writeFile(join(root, "binary"), Buffer.from([1, 0, 3]));

  await expect(
    readWorkspaceFile(root, "binary", "text", config.limits, signal),
  ).rejects.toMatchObject({ code: "unsupported" });

  const utf16 = Buffer.from("\uFEFFWindows PowerShell 中文\r\n", "utf16le");

  await writeFile(join(root, "redirected.txt"), utf16);

  await expect(
    readWorkspaceFile(root, "redirected.txt", "text", config.limits, signal),
  ).rejects.toMatchObject({
    code: "unsupported",
    message:
      "Only UTF-8 text without NUL characters can be edited. Download the original file to use it locally.",
  });

  const download = await readWorkspaceFile(
    root,
    "redirected.txt",
    "download",
    config.limits,
    signal,
  );

  expect(await download.read(0, download.meta.size)).toEqual(utf16);
  await download.finish();
  await writeFile(join(root, "invalid"), Buffer.from([0xff]));

  await expect(
    readWorkspaceFile(root, "invalid", "text", config.limits, signal),
  ).rejects.toMatchObject({ code: "unsupported", message: "File is not valid UTF-8 text" });

  await writeFile(join(root, "invalid-with-nul"), Buffer.from([0xff, 0]));

  await expect(
    readWorkspaceFile(root, "invalid-with-nul", "text", config.limits, signal),
  ).rejects.toMatchObject({
    code: "unsupported",
    message:
      "Only UTF-8 text without NUL characters can be edited. Download the original file to use it locally.",
  });

  await writeFile(join(root, "mixed"), "a\r\nb\r\nc\n");
  config.limits.editorBytes = 8;

  await expect(
    readWorkspaceFile(root, "mixed", "text", config.limits, signal),
  ).rejects.toMatchObject({ code: "limit_exceeded" });

  await writeFile(join(root, "empty"), "");
  const empty = await readWorkspaceFile(root, "empty", "text", config.limits, signal);

  await empty.finish();
  expect(empty.meta.size).toBe(0);
});

test.each([
  { name: "empty", raw: "", text: "", saved: "", bom: false, lineEnding: "lf", mixed: false },
  {
    name: "BOM only",
    raw: "\uFEFF",
    text: "",
    saved: "\uFEFF",
    bom: true,
    lineEnding: "lf",
    mixed: false,
  },
  {
    name: "Unicode without line endings",
    raw: "中😀",
    text: "中😀",
    saved: "中😀",
    bom: false,
    lineEnding: "lf",
    mixed: false,
  },
  {
    name: "BOM with CRLF",
    raw: "\uFEFFa\r\n中😀\r\n",
    text: "a\n中😀\n",
    saved: "\uFEFFa\r\n中😀\r\n",
    bom: true,
    lineEnding: "crlf",
    mixed: false,
  },
  {
    name: "mixed LF with BOM",
    raw: "\uFEFFa\r\nb\n",
    text: "a\nb\n",
    saved: "\uFEFFa\nb\n",
    bom: true,
    lineEnding: "lf",
    mixed: true,
  },
  {
    name: "CR only",
    raw: "a\rb\r",
    text: "a\nb\n",
    saved: "a\nb\n",
    bom: false,
    lineEnding: "lf",
    mixed: true,
  },
  {
    name: "mixed CRLF with a lone LF",
    raw: "a\r\nb\r\nc\n",
    text: "a\nb\nc\n",
    saved: "a\r\nb\r\nc\r\n",
    bom: false,
    lineEnding: "crlf",
    mixed: true,
  },
  {
    name: "mixed CRLF with a lone CR",
    raw: "a\r\nb\r\nc\r",
    text: "a\nb\nc\n",
    saved: "a\r\nb\r\nc\r\n",
    bom: false,
    lineEnding: "crlf",
    mixed: true,
  },
  {
    name: "a second BOM remains content",
    raw: "\uFEFF\uFEFFa",
    text: "\uFEFFa",
    saved: "\uFEFF\uFEFFa",
    bom: true,
    lineEnding: "lf",
    mixed: false,
  },
])("text reads preserve $name and enforce both original and saved byte capacity", async (item) => {
  const { root, signal, config } = await setup();
  const original = Buffer.from(item.raw);
  const saved = Buffer.from(item.saved);

  await writeFile(join(root, "text"), original);
  config.limits.editorBytes = Math.max(original.length, saved.length);
  const read = await readWorkspaceFile(root, "text", "text", config.limits, signal);

  expect(read.meta).toMatchObject({
    size: original.length,
    bom: item.bom,
    lineEnding: item.lineEnding,
    mixedLineEndings: item.mixed,
  });

  const bytes = await read.read(0, read.meta.size);

  expect(bytes).toEqual(original);
  const decoded = decodeText(bytes);

  expect(decoded.raw).toBe(item.raw);
  expect(decoded.text).toBe(item.text);
  expect(Buffer.from(encodeText(decoded.text, decoded.format))).toEqual(saved);
  await read.finish();
  if (original.length !== saved.length) {
    config.limits.editorBytes = Math.min(original.length, saved.length);

    await expect(
      readWorkspaceFile(root, "text", "text", config.limits, signal),
    ).rejects.toMatchObject({ code: "limit_exceeded" });
  }
});

test("automatic open uses content and independent limits while preserving text semantics", async () => {
  const { root, signal, config } = await setup();

  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
    "base64",
  );

  config.limits.editorBytes = 32;
  await writeFile(join(root, "extensionless"), png);
  const image = await readWorkspaceFile(root, "extensionless", "open", config.limits, signal);

  expect(image.meta).toMatchObject({ contentType: "image/png", width: 1, height: 1 });
  expect(await image.read(0, image.meta.size)).toEqual(png);
  await image.finish();

  await expect(
    readWorkspaceFile(root, "extensionless", "text", config.limits, signal),
  ).rejects.toMatchObject({
    code: "limit_exceeded",
  });

  await writeFile(join(root, "text.png"), "\uFEFFtext\r\n");
  const text = await readWorkspaceFile(root, "text.png", "open", config.limits, signal);

  expect(text.meta).toMatchObject({
    contentType: "text/plain; charset=utf-8",
    bom: true,
    lineEnding: "crlf",
  });

  expect(text.meta.revision).toBeTruthy();
  await writeFile(join(root, "text.png"), "changed");
  expect((await text.read(0, text.meta.size)).toString()).toBe("\uFEFFtext\r\n");
  await text.finish();
  await writeFile(join(root, "large"), "x".repeat(33));

  await expect(
    readWorkspaceFile(root, "large", "open", config.limits, signal),
  ).rejects.toMatchObject({
    code: "limit_exceeded",
  });

  config.limits.imagePixels = 0;

  await expect(
    readWorkspaceFile(root, "extensionless", "open", config.limits, signal),
  ).rejects.toMatchObject({
    code: "limit_exceeded",
  });

  await writeFile(join(root, "broken"), png.subarray(0, 12));

  await expect(
    readWorkspaceFile(root, "broken", "open", config.limits, signal),
  ).rejects.toMatchObject({
    code: "unsupported",
  });
});

test("exclusive saves reject occupied targets and clean up only their own file", async () => {
  const { files, id, root, signal } = await setup();
  const createOnly = true;
  const contents = Buffer.from("new");

  await writeFile(join(root, ".kiteline-unregistered.tmp"), "keep");
  const race = await files.prepare(id, "./new", contents.length, createOnly, undefined, signal);

  await race.temporary.write(contents, signal);
  await symlink("missing", join(root, "new"));
  await expect(files.save(race, signal)).rejects.toMatchObject({ code: "EEXIST" });
  await race.temporary.dispose();

  await expect(
    files.prepare(id, "./new", contents.length, createOnly, undefined, signal),
  ).rejects.toMatchObject({
    code: "conflict",
    details: { path: race.path },
  });

  expect(await readlink(join(root, "new"))).toBe("missing");
  expect(await readFile(join(root, ".kiteline-unregistered.tmp"), "utf8")).toBe("keep");
  expect((await readdir(root)).sort()).toEqual([".kiteline-unregistered.tmp", "new"]);
});

test("lowering the editor limit still allows saving a reduced draft against its original version", async () => {
  const { files, id, root, config, signal } = await setup();

  await writeFile(join(root, "a"), "long baseline");
  const before = await readWorkspaceFile(root, "a", "text", config.limits, signal);

  await before.finish();
  config.limits.editorBytes = 4;
  const write = await files.prepare(id, "a", 3, false, before.meta.revision, signal);

  await write.temporary.write(Buffer.from("new"), signal);
  await files.save(write, signal);
  await write.temporary.dispose();
  expect(await readFile(join(root, "a"), "utf8")).toBe("new");
});

test("cancelled temporary writers are cleaned after their real writes finish", async () => {
  const { files, id, root, signal } = await setup();
  const cancelled = await files.prepare(id, "cancelled", 6, true, undefined, signal);

  await cancelled.temporary.write(Buffer.from("one"), signal);
  const controller = new AbortController();

  controller.abort(new Error("cancelled"));

  await expect(cancelled.temporary.write(Buffer.from("two"), controller.signal)).rejects.toThrow(
    "cancelled",
  );

  await cancelled.temporary.dispose();
  expect(await readdir(root)).toEqual([]);
});

test.each(["invalid repository config", "invalid global config", "missing Git"])(
  "a text save can replace the original with %s",
  async (failure): Promise<void> => {
    const { files, id, root, signal, config } = await setup();
    const path = "article.md";
    const draft = Buffer.from("revised text");
    const createOnly = false;
    const invalid = "[unfinished section";

    await gitRepoFixture(root);
    await writeFile(join(root, path), "original");
    const opened = await readWorkspaceFile(root, path, "text", config.limits, signal);

    await opened.finish();

    const write = await files.prepare(
      id,
      path,
      draft.length,
      createOnly,
      opened.meta.revision,
      signal,
    );

    try {
      switch (failure) {
        case "missing Git":
          vi.stubEnv("PATH", root);
          break;
        case "invalid global config": {
          const globalConfig = join(root, ".gitconfig");

          await writeFile(globalConfig, invalid);
          vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
          break;
        }

        case "invalid repository config":
          await writeFile(join(root, ".git/config"), invalid);
          break;
      }

      await write.temporary.write(draft, signal);
      await files.save(write, signal);
      expect(await readFile(join(root, path))).toEqual(draft);
    } finally {
      vi.unstubAllEnvs();
      await write.temporary.dispose();
    }
  },
);

test("saving stops for an external edit made while the draft is closed for publication", async () => {
  const { files, id, root, signal, config } = await setup();
  const path = "article.md";
  const draft = Buffer.from("my draft");
  const createOnly = false;

  await writeFile(join(root, path), "original");
  const opened = await readWorkspaceFile(root, path, "text", config.limits, signal);

  await opened.finish();

  const write = await files.prepare(
    id,
    path,
    draft.length,
    createOnly,
    opened.meta.revision,
    signal,
  );

  try {
    await write.temporary.write(draft, signal);
    const close = write.temporary.handle.close.bind(write.temporary.handle);

    vi.spyOn(write.temporary.handle, "close").mockImplementationOnce(async () => {
      await close();
      await writeFile(join(root, path), "external edit");
    });

    await expect(files.save(write, signal)).rejects.toMatchObject({ code: "conflict" });
    expect(await readFile(join(root, path), "utf8")).toBe("external edit");
  } finally {
    await write.temporary.dispose();
  }
});

test("a prepared save occupies its real path through aliases until cleanup", async () => {
  const { root, files, config, id, signal } = await setup();
  const path = "article.md";
  const alias = "article-link";
  const original = Buffer.from("draft");
  const edited = Buffer.from("revised");

  await writeFile(join(root, path), original);
  await symlink(path, join(root, alias));
  const read = await readWorkspaceFile(root, alias, "text", config.limits, signal);

  await read.finish();

  const prepare = (name: string): Promise<TextWrite> =>
    files.prepare(id, name, edited.length, false, read.meta.revision, signal);

  const pending = await prepare(alias);

  try {
    await expect(prepare(path)).rejects.toMatchObject({ code: "busy" });
    await pending.temporary.write(edited, signal);
    await expect(prepare(alias)).rejects.toMatchObject({ code: "busy" });
    expect(await readFile(join(root, path))).toEqual(original);
  } finally {
    await pending.temporary.dispose();
  }

  const next = await prepare(path);

  try {
    await next.temporary.write(edited, signal);
    await files.save(next, signal);
    expect(await readFile(join(root, path))).toEqual(edited);
  } finally {
    await next.temporary.dispose();
  }
});
