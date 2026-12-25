import type { AgentConfig } from "../src/config.js";
import { tmpdir } from "node:os";
import { afterEach, expect, test, vi } from "vitest";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  readdir,
  appendFile,
  truncate,
  rename,
  symlink,
  lstat,
  chmod,
  rm,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { attachmentDirectoryName } from "@kiteline/shared/protocol";
import { parse } from "@kiteline/shared/node/cli";
import { testConfig } from "./support/config.js";
import { MetadataStore } from "../src/metadata.js";
import { BinaryFiles } from "../src/files/upload.js";
import { readWorkspaceFile } from "../src/files/read.js";
import { locate, versionOf } from "../src/files/paths.js";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

async function setup(): Promise<{
  home: string;
  root: string;
  config: AgentConfig;
  id: string;
  files: BinaryFiles;
  signal: AbortSignal;
}> {
  const home = await mkdtemp(join(tmpdir(), "kiteline-binary-"));

  roots.push(home);
  const root = join(home, "project");

  await mkdir(root);
  const config = testConfig(home, { limits: { editorBytes: 4 } });
  const metadata = new MetadataStore(config, () => {});
  const { id } = await metadata.add(root);
  const files = new BinaryFiles(config, metadata);

  return { home, root, config, id, files, signal: new AbortController().signal };
}

function localDay(): string {
  const date = new Date();

  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

test("attachments use the device local date rather than the UTC day", async () => {
  vi.stubEnv("TZ", "Pacific/Kiritimati");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T12:30:00Z"));
  try {
    const { files, id, signal } = await setup();
    const upload = await files.prepareAttachment(id, "image.png", 1, signal);

    try {
      expect(upload.path).toBe(".kiteline-attachments/2026-01-02/image.png");
    } finally {
      await upload.temporary.dispose();
    }
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});

test.each([
  ["截图.png", "截图.png"],
  ["报告 (1).pdf", "报告-1.pdf"],
  ["截图_2026 + test.png", "截图-2026-test.png"],
  ["日本語 한글 العربية e\u0301.png", "日本語-한글-العربية-e\u0301.png"],
  ["a/b\\c?.png", "a-b-c.png"],
  ["--résumé---日本語--.png", "résumé-日本語.png"],
])("attachment name %s keeps international characters", async (name, expected) => {
  const { files, id, signal } = await setup();
  const upload = await files.prepareAttachment(id, name, 1, signal);

  try {
    expect(upload.path).toBe(`.kiteline-attachments/${localDay()}/${expected}`);
  } finally {
    await upload.temporary.dispose();
  }
});

test("concurrent same-name attachments publish distinct final paths without overwriting", async () => {
  const { files, id, root, signal } = await setup();

  const uploads = await Promise.all(
    ["one", "two", "tri"].map(async (body) => {
      const upload = await files.prepareAttachment(id, "image.png", 3, signal);

      await upload.temporary.write(Buffer.from(body), signal);

      return upload;
    }),
  );

  const folder = `.kiteline-attachments/${localDay()}`;

  await writeFile(join(root, folder, "image-2.png"), "keep");
  try {
    const results = await Promise.all(uploads.map((upload) => files.save(upload, signal)));

    expect(results.map((result) => result.path)).toEqual([
      `${folder}/image.png`,
      `${folder}/image-3.png`,
      `${folder}/image-4.png`,
    ]);

    expect(
      await Promise.all(results.map((result) => readFile(join(root, result.path), "utf8"))),
    ).toEqual(["one", "two", "tri"]);

    expect(await readFile(join(root, folder, "image-2.png"), "utf8")).toBe("keep");
  } finally {
    for (const upload of uploads) {
      await upload.temporary.dispose();
    }
  }
});

const maximumAttachmentNameBytes = 255;
const asciiExtensionPrefix = "a.";
const unicodeExtensionPrefix = "文ab.";

test.each([
  {
    label: "ASCII",
    name:
      asciiExtensionPrefix +
      "b".repeat(maximumAttachmentNameBytes - Buffer.byteLength(asciiExtensionPrefix)),
  },
  {
    label: "Unicode",
    name:
      unicodeExtensionPrefix +
      "字".repeat(
        (maximumAttachmentNameBytes - Buffer.byteLength(unicodeExtensionPrefix)) /
          Buffer.byteLength("字"),
      ),
  },
])(
  "same-name attachments with a full-length $label extension publish both bodies",
  async ({ name }) => {
    const { files, id, root, signal } = await setup();
    const bodies = ["first attachment", "second attachment"];

    const uploads = await Promise.all(
      bodies.map(async (body) => {
        const upload = await files.prepareAttachment(id, name, Buffer.byteLength(body), signal);

        await upload.temporary.write(Buffer.from(body), signal);

        return upload;
      }),
    );

    try {
      const results = await Promise.all(uploads.map((upload) => files.save(upload, signal)));

      expect(new Set(results.map((result) => result.path)).size).toBe(bodies.length);

      expect(results.map((result) => result.path)).toContainEqual(
        expect.stringMatching(/-2(?:\.|$)/),
      );

      for (const result of results) {
        const filename = result.path.split("/").at(-1)!;

        expect(Buffer.byteLength(filename)).toBeLessThanOrEqual(maximumAttachmentNameBytes);
        expect(filename).not.toContain("\ufffd");
      }

      expect(
        await Promise.all(results.map((result) => readFile(join(root, result.path), "utf8"))),
      ).toEqual(bodies);
    } finally {
      for (const upload of uploads) {
        await upload.temporary.dispose();
      }
    }
  },
);

test.each([
  [".", "file"],
  ["..", "file"],
  [".-", ".-"],
  [". -", ".-"],
  ["..-", "..-"],
  [".. -", "..-"],
])("attachment trimming preserves a valid component for %s", async (name, expected) => {
  const { files, id, signal } = await setup();
  const upload = await files.prepareAttachment(id, name, 1, signal);

  try {
    expect(upload.path).toBe(`.kiteline-attachments/${localDay()}/${expected}`);
  } finally {
    await upload.temporary.dispose();
  }
});

// POSIX allows the device names that Windows must keep protected by the leading hyphen.
test.skipIf(process.platform !== "win32").each(["-CON.txt", "-nul.txt", "-COM1.txt"])(
  "attachment trimming does not create the Windows device name %s",
  async (name) => {
    const { files, id, signal } = await setup();
    const upload = await files.prepareAttachment(id, name, 1, signal);

    try {
      expect(upload.path).toBe(`.kiteline-attachments/${localDay()}/${name}`);
    } finally {
      await upload.temporary.dispose();
    }
  },
);

test.each([
  "a".repeat(400) + ".png",
  "截图".repeat(100) + ".png",
  "a." + "b".repeat(253),
  "文ab." + "字".repeat(83),
  "file." + "extension".repeat(40),
  "截图",
  "...",
  "name.png...",
])("attachment names remain valid complete components for %s", async (name) => {
  const { files, id, root, signal } = await setup();
  const upload = await files.prepareAttachment(id, name, 1, signal);

  try {
    const filename = upload.path.split("/").at(-1)!;

    expect(Buffer.byteLength(filename)).toBeLessThanOrEqual(255);
    expect(filename).toMatch(/^[\p{L}\p{M}\p{N}._-]+$/u);
    expect(filename.endsWith(".")).toBe(false);
    await upload.temporary.write(Buffer.from("x"), signal);
    await files.save(upload, signal);
    expect(await readFile(join(root, upload.path), "utf8")).toBe("x");
  } finally {
    await upload.temporary.dispose();
  }
});

test.each(["root-file", "root-link", "ignore-directory", "ignore-link", "date-link"])(
  "attachments reject an occupied %s without writing outside",
  async (kind) => {
    const { files, id, root, home, signal } = await setup();
    const directory = join(root, ".kiteline-attachments");
    const outside = join(home, "outside");

    await mkdir(outside);
    await writeFile(join(outside, "keep"), "keep");
    if (kind === "root-file") {
      await writeFile(directory, "keep");
    } else if (kind === "root-link") {
      await symlink(outside, directory, process.platform === "win32" ? "junction" : "dir");
    } else {
      await mkdir(directory);
      if (kind === "ignore-directory") {
        await mkdir(join(directory, ".gitignore"));
      }

      if (kind === "ignore-link") {
        await symlink(join(outside, "keep"), join(directory, ".gitignore"), "file");
      }

      if (kind === "date-link") {
        await symlink(
          outside,
          join(directory, localDay()),
          process.platform === "win32" ? "junction" : "dir",
        );
      }
    }

    await expect(files.prepareAttachment(id, "image.png", 1, signal)).rejects.toMatchObject({
      code: "conflict",
    });

    expect(await readdir(outside)).toEqual(["keep"]);
    expect(await readFile(join(outside, "keep"), "utf8")).toBe("keep");
  },
);

test("attachment publication rejects a changed date directory", async () => {
  const { files, id, root, signal } = await setup();
  const upload = await files.prepareAttachment(id, "image.png", 1, signal);

  try {
    await upload.temporary.write(Buffer.from("x"), signal);
    // Windows requires closing the staged file before its parent can be moved.
    await upload.temporary.seal(0o600);
    const directory = join(root, ".kiteline-attachments", localDay());
    const originalEntries = await readdir(directory);
    const movedDirectory = directory + "-old";

    await rename(directory, movedDirectory);
    await mkdir(directory);
    await expect(files.save(upload, signal)).rejects.toMatchObject({ code: "conflict" });
    expect(await readdir(directory)).toEqual([]);
    expect(await readdir(movedDirectory)).toEqual(originalEntries);
    expect(originalEntries).toHaveLength(1);
    expect(await readFile(join(movedDirectory, originalEntries[0]!), "utf8")).toBe("x");
  } finally {
    await upload.temporary.dispose();
  }
});

test("a partial ignore write cannot make the next attachment visible to ordinary Git staging", async () => {
  const { files, id, root, signal } = await setup();
  const ignore = join(root, attachmentDirectoryName, ".gitignore");
  const openFile = fs.open;

  const opening = vi.spyOn(fs, "open").mockImplementation(async (path, ...options) => {
    const file = await openFile(path, ...options);

    if (typeof path === "string" && basename(dirname(path)) === attachmentDirectoryName) {
      const writeFile = file.writeFile.bind(file);

      file.writeFile = async () => {
        await writeFile("partial");
        throw Object.assign(new Error("No space left on device"), { code: "ENOSPC" });
      };
    }

    return file;
  });

  syncBuiltinESMExports();
  try {
    await expect(files.prepareAttachment(id, "image.png", 1, signal)).rejects.toMatchObject({
      code: "ENOSPC",
    });

    await expect(readFile(ignore)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    opening.mockRestore();
    syncBuiltinESMExports();
  }

  const upload = await files.prepareAttachment(id, "image.png", 1, signal);

  try {
    await upload.temporary.write(Buffer.from("x"), signal);
    await files.save(upload, signal);
  } finally {
    await upload.temporary.dispose();
  }

  expect(await readFile(ignore, "utf8")).toBe("*\n");
  await writeFile(join(root, "keep.txt"), "keep");
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "add", "-A"]);
  expect(execFileSync("git", ["-C", root, "ls-files"], { encoding: "utf8" })).toBe("keep.txt\n");
});

test("binary upload is independent of text limits and replaces only the confirmed link entry", async () => {
  const { root, id, files, signal } = await setup();

  await writeFile(join(root, "shared"), "original");
  await symlink("shared", join(root, "config"));
  const where = await locate(root, "config");

  const version = versionOf(where, await lstat(where.absolute, { bigint: true }));

  await expect(files.prepare(id, "config", 300_000, true, undefined, signal)).rejects.toMatchObject(
    {
      code: "conflict",
      details: { current: { targetVersion: version } },
    },
  );

  const command = parse([
    "files",
    "upload",
    "config",
    "--file",
    "local",
    "--replace-version",
    version,
  ]);

  expect(command).toMatchObject({ command: "files upload", replaceVersion: version });

  const bytes = Buffer.alloc(300_000, 0xff);
  const upload = await files.prepare(id, "config", bytes.length, false, version, signal);

  try {
    for (let i = 0; i < bytes.length; i += 65536) {
      await upload.temporary.write(bytes.subarray(i, i + 65536), signal);
    }

    expect(await files.save(upload, signal)).toMatchObject({ path: "config", size: bytes.length });
  } finally {
    await upload.temporary.dispose();
  }

  expect(await readFile(join(root, "config"))).toEqual(bytes);
  expect(await readFile(join(root, "shared"), "utf8")).toBe("original");
  const info = await lstat(join(root, "config"));

  expect(info.isFile()).toBe(true);
  // Windows file permissions are governed by ACLs rather than POSIX mode bits.
  if (process.platform !== "win32") {
    expect(info.mode & 0o777).toBe(0o666 & ~process.umask());
  }

  expect((await readdir(root)).filter((name) => name.startsWith(".kiteline-"))).toEqual([]);
  const competing = await files.prepare(id, "new", 3, true, undefined, signal);

  await competing.temporary.write(Buffer.from("new"), signal);
  await writeFile(join(root, "new"), "competitor");
  await expect(files.save(competing, signal)).rejects.toMatchObject({ code: "conflict" });
  await competing.temporary.dispose();
  expect(await readFile(join(root, "new"), "utf8")).toBe("competitor");
});

// Windows files do not expose POSIX executable and group permission bits.
test.skipIf(process.platform === "win32").each([0o600, 0o755, undefined])(
  "upload preserves regular target permissions: %s",
  async (mode) => {
    const { root, id, files, signal } = await setup();
    const path = join(root, "target");
    let version: string | undefined;

    if (mode !== undefined) {
      await writeFile(path, "before");
      await chmod(path, mode);
      const where = await locate(root, "target");

      version = versionOf(where, await lstat(path, { bigint: true }));
    }

    const upload = await files.prepare(id, "target", 5, mode === undefined, version, signal);

    try {
      await upload.temporary.write(Buffer.from("after"), signal);
      await files.save(upload, signal);
    } finally {
      await upload.temporary.dispose();
    }

    expect(await readFile(path, "utf8")).toBe("after");
    expect((await lstat(path)).mode & 0o777).toBe(mode ?? 0o666 & ~process.umask());
    expect((await readdir(root)).filter((name) => name.startsWith(".kiteline-"))).toEqual([]);
  },
);

test("upload cancellation and changed targets leave no published or temporary file", async () => {
  const { root, id, files, signal } = await setup();
  const controller = new AbortController();
  const upload = await files.prepare(id, "cancelled", 1, true, undefined, signal);

  await upload.temporary.write(Buffer.from("x"), signal);
  controller.abort();
  await expect(files.save(upload, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  await upload.temporary.dispose();
  await expect(lstat(join(root, "cancelled"))).rejects.toMatchObject({ code: "ENOENT" });

  const path = join(root, "changed");

  await writeFile(path, "before", { mode: 0o600 });
  const where = await locate(root, "changed");
  const version = versionOf(where, await lstat(path, { bigint: true }));
  const changed = await files.prepare(id, "changed", 1, false, version, signal);

  await changed.temporary.write(Buffer.from("x"), signal);
  await writeFile(path, "external");
  await expect(files.save(changed, signal)).rejects.toMatchObject({ code: "conflict" });
  await changed.temporary.dispose();
  expect(await readFile(path, "utf8")).toBe("external");
  // Windows file permissions are governed by ACLs rather than POSIX mode bits.
  if (process.platform !== "win32") {
    expect((await lstat(path)).mode & 0o777).toBe(0o600);
  }

  expect((await readdir(root)).filter((name) => name.startsWith(".kiteline-"))).toEqual([]);
});

test("download retains the initial handle and length while append, replace or late truncation is allowed", async () => {
  const { root, signal, config } = await setup();

  await writeFile(join(root, "log"), "abcdef");
  const reading = await readWorkspaceFile(root, "log", "download", config.limits, signal);

  await appendFile(join(root, "log"), "new tail");
  await rename(join(root, "log"), join(root, "old"));
  await writeFile(join(root, "log"), "replacement");
  expect(reading.meta.size).toBe(6);
  expect((await reading.read(0, 2)).toString()).toBe("ab");
  expect((await reading.read(2, 4)).toString()).toBe("cdef");
  await truncate(join(root, "old"), 0);
  await reading.finish();
  const short = await readWorkspaceFile(root, "log", "download", config.limits, signal);

  await truncate(join(root, "log"), 0);
  await expect(short.read(0, short.meta.size)).rejects.toMatchObject({ code: "io_error" });
  await short.close();
  const empty = await readWorkspaceFile(root, "log", "download", config.limits, signal);

  expect(empty.meta.size).toBe(0);
  await empty.finish();
});

test("image metadata and buffered bytes stay consistent after later disk changes", async () => {
  const { root, signal, config } = await setup();

  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
    "base64",
  );

  await writeFile(join(root, "image.wrong-extension"), png);

  const image = await readWorkspaceFile(
    root,
    "image.wrong-extension",
    "image",
    config.limits,
    signal,
  );

  expect(image.meta).toMatchObject({ contentType: "image/png", width: 1, height: 1 });
  expect(await image.read(0, png.length)).toEqual(png);
  await appendFile(join(root, "image.wrong-extension"), "changed");
  expect(await image.read(0, image.meta.size)).toEqual(png);
  await image.finish();
  config.limits.imagePixels = 0;

  await expect(
    readWorkspaceFile(root, "image.wrong-extension", "image", config.limits, signal),
  ).rejects.toMatchObject({
    code: "limit_exceeded",
  });

  await writeFile(join(root, "fake.png"), "<svg></svg>");

  await expect(
    readWorkspaceFile(root, "fake.png", "image", config.limits, signal),
  ).rejects.toMatchObject({
    code: "unsupported",
  });
});
