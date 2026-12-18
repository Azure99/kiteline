import { tmpdir } from "node:os";
import { agentLimits } from "../src/limits.js";
import { afterEach, expect, test, vi } from "vitest";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { AppError } from "@kiteline/shared/protocol";
import { searchFiles } from "../src/files/search.js";
import * as paths from "../src/files/paths.js";

const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

async function setup(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "kiteline-search-"));

  roots.push(root);

  return root;
}

const signal = () => new AbortController().signal;

test("search uses bundled rg when PATH contains a different executable", async () => {
  const root = await setup();
  const tools = await setup();

  await writeFile(join(root, "file.txt"), "needle\n");
  if (process.platform === "win32") {
    await copyFile(process.execPath, join(tools, "rg.exe"));
  } else {
    await writeFile(join(tools, "rg"), "#!/bin/sh\nexit 42\n", { mode: 0o755 });
  }

  vi.stubEnv("PATH", tools + delimiter + process.env.PATH);
  const result = await searchFiles(root, "content", "needle", false, signal());

  expect(result.matches).toMatchObject([{ path: "file.txt", text: "needle" }]);
});

test.each([
  ["ASCII identifiers", "fooBar foo foo_ foo1", "foo", [[7, 10]]],
  ["Chinese", "前中文 中文 中文后", "中文", [[4, 6]]],
  [
    "language punctuation",
    "$foo foo-bar foo$bar",
    "foo",
    [
      [1, 4],
      [5, 8],
      [13, 16],
    ],
  ],
  [
    "non-word query",
    "a$value $value $valueSuffix $$value",
    "$value",
    [
      [8, 14],
      [29, 35],
    ],
  ],
  ["combining marks", "\u0301foo foo\u0301 foo", "foo", [[10, 13]]],
  ["connector punctuation", "\u203ffoo foo\u203f foo", "foo", [[10, 13]]],
  ["join controls", "\u200cfoo foo\u200d foo", "foo", [[10, 13]]],
  ["astral letters and emoji", "𐐀foo foo𐐀 😀foo😀", "foo", [[14, 17]]],
  ["recent Unicode letters", "\u{11f04}foo foo", "foo", [[6, 9]]],
] as const)(
  "whole-word content search uses rg's Unicode boundaries: %s",
  async (_, text, query, ranges) => {
    const root = await setup();

    await writeFile(join(root, "words.txt"), `${text}\r\n`);

    expect(await searchFiles(root, "content", query, false, signal(), true)).toMatchObject({
      matches: [
        {
          path: "words.txt",
          line: 1,
          byteColumn: Buffer.byteLength(text.slice(0, ranges[0]![0])),
          text,
          ranges,
        },
      ],
      truncated: false,
    });
  },
);

test("a whole-word hit beyond the snippet keeps rg's first byte column", async () => {
  const root = await setup();
  const prefix = `${"😀".repeat(agentLimits.searchLineBytes)}fooBar `;

  await writeFile(join(root, "long.txt"), `\uFEFFhead\r\n${prefix}foo foo\r\n`);
  const result = await searchFiles(root, "content", "foo", false, signal(), true);

  expect(result).toMatchObject({
    matches: [
      {
        path: "long.txt",
        line: 2,
        byteColumn: Buffer.byteLength(prefix),
        ranges: [],
        truncated: true,
      },
    ],
    truncated: true,
  });
});

test("content search waits for metadata before returning records in line order", async () => {
  const root = await setup();

  await writeFile(join(root, "ordered.txt"), "needle one\nneedle two\nneedle three\n");
  let enter!: () => void;
  let release!: () => void;

  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });

  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  vi.spyOn(paths, "gitMetadataPath").mockImplementation(async () => {
    enter();
    await gate;

    return false;
  });

  let settled = false;

  const searching = searchFiles(root, "content", "needle", false, signal()).then((result) => {
    settled = true;

    return result;
  });

  try {
    await entered;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    release();
    const result = await searching;

    expect(result.truncated).toBe(false);

    expect(result.matches.map(({ line, text }) => ({ line, text }))).toEqual([
      { line: 1, text: "needle one" },
      { line: 2, text: "needle two" },
      { line: 3, text: "needle three" },
    ]);
  } finally {
    release();
    await searching;
  }
});

test("an asynchronous metadata failure rejects content search", async () => {
  const root = await setup();

  await writeFile(join(root, "file.txt"), "needle one\nneedle two\n");

  vi.spyOn(paths, "gitMetadataPath").mockImplementation(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    throw new Error("Metadata lookup failed");
  });

  await expect(searchFiles(root, "content", "needle", false, signal())).rejects.toMatchObject({
    code: "io_error",
  });
});

test.each(["name", "content"] as const)(
  "a deadline during a metadata lookup freezes %s results and stops consumption",
  async (mode) => {
    const root = await setup();

    await writeFile(join(root, "a.txt"), "needle");
    await writeFile(join(root, "b.txt"), "needle");
    let enter!: () => void;
    let release!: () => void;

    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });

    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const lookup = vi.spyOn(paths, "gitMetadataPath").mockImplementation(async () => {
      enter();
      await gate;

      return false;
    });

    const controller = new AbortController();

    const searching = searchFiles(
      root,
      mode,
      mode === "name" ? "" : "needle",
      false,
      controller.signal,
    );

    try {
      await entered;
      controller.abort(new AppError("timeout", "timeout"));
      const result = await searching;

      expect(result).toEqual({ matches: [], truncated: true });
      release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(result).toEqual({ matches: [], truncated: true });
      expect(lookup).toHaveBeenCalledTimes(1);
    } finally {
      release();
      controller.abort();
      await searching.catch(() => {});
    }
  },
);

for (const { names, raw } of [
  { names: ["中文 name.txt", "[literal].txt", "-dash.txt"], raw: false },
  // Windows entry names cannot contain newline, backslash or invalid UTF-8 bytes.
  { names: ["line\nname.txt", "literal\\name.txt"], raw: true },
]) {
  test.skipIf(raw && process.platform === "win32")(
    `real rg respects ignore rules and literal paths (raw=${raw})`,
    async () => {
      const root = await setup();

      await mkdir(join(root, ".git"));
      await writeFile(join(root, ".git", "hidden"), "needle");
      await writeFile(join(root, ".gitignore"), "ignored.txt\n");
      await writeFile(join(root, "ignored.txt"), "needle");
      await writeFile(join(root, ".visible"), "needle");
      for (const name of names) {
        await writeFile(join(root, name), "needle");
      }

      if (raw) {
        await writeFile(Buffer.concat([Buffer.from(root + "/"), Buffer.from([0xff])]), "needle");
      }

      await symlink(root, join(root, "loop"));
      const found = await searchFiles(root, "name", "", false, signal());

      expect(found.matches.map((item) => item.path).sort()).toEqual(
        [".gitignore", ".visible", ...names].sort(),
      );

      expect(found.truncated).toBe(raw);
      const all = await searchFiles(root, "content", "needle", true, signal());

      expect(all.matches.map((item) => item.path).sort()).toEqual(
        [".visible", "ignored.txt", ...names].sort(),
      );

      expect(all.truncated).toBe(raw);
    },
  );
}

test("content results use UTF-16 highlights, base64 bodies and bounded long-line fragments", async () => {
  const root = await setup();

  await writeFile(join(root, "unicode.txt"), "前😀 -字面.* 后\n");
  const unicode = await searchFiles(root, "content", "-字面.*", false, signal());

  expect(unicode.matches).toEqual([
    {
      path: "unicode.txt",
      line: 1,
      byteColumn: 8,
      text: "前😀 -字面.* 后",
      ranges: [[4, 9]],
      truncated: false,
    },
  ]);

  await writeFile(join(root, "bytes.txt"), Buffer.from([0xff, 0x61, 0x62, 0x63, 10]));
  const bytes = await searchFiles(root, "content", "abc", false, signal());

  expect(bytes.matches[0]).toMatchObject({ text: "�abc", ranges: [[1, 4]] });
  await writeFile(join(root, "bytes.txt"), Buffer.from([0xe2, 0x82, 0x61, 0x62, 0x63, 10]));

  expect((await searchFiles(root, "content", "abc", false, signal())).matches[0]).toMatchObject({
    text: "�abc",
    ranges: [[1, 4]],
  });

  await writeFile(join(root, "long.txt"), "a".repeat(2 * 1024 * 1024) + "needle\n");
  const long = await searchFiles(root, "content", "needle", false, signal());

  expect(long.matches[0]).toMatchObject({ path: "long.txt", line: 1, truncated: true, ranges: [] });
  expect(long.matches[0]!.text!.length).toBe(agentLimits.searchLineBytes);
  expect(long.truncated).toBe(true);
  await writeFile(join(root, "many.txt"), "needle\n".repeat(agentLimits.searchMatches + 1));
  const many = await searchFiles(root, "content", "needle", false, signal());

  expect(many.matches.length).toBe(agentLimits.searchMatches);
  expect(many.truncated).toBe(true);
});

test("cancellation and deadlines stop rg and differ from no matches", async () => {
  const root = await setup();

  await writeFile(join(root, "large"), "a".repeat(16 * 1024 * 1024));
  const cancelled = new AbortController();
  const task = searchFiles(root, "content", "nothing", false, cancelled.signal);

  cancelled.abort(new AppError("cancelled", "cancelled"));
  await expect(task).rejects.toMatchObject({ code: "cancelled" });
  const expired = new AbortController();
  const timed = searchFiles(root, "content", "nothing", false, expired.signal);

  expired.abort(new AppError("timeout", "timeout"));
  expect(await timed).toEqual({ matches: [], truncated: true });

  expect(await searchFiles(root, "content", "nothing", false, signal())).toEqual({
    matches: [],
    truncated: false,
  });
});

test("quoted global excludes and escaped directory rules apply to both search modes", async () => {
  const home = await setup();
  const root = join(home, "project");

  await mkdir(join(root, ".git"), { recursive: true });
  await mkdir(join(root, "build"));
  await writeFile(join(home, ".gitconfig"), '[core]\n excludesFile = "~/rules"\n');
  await writeFile(join(home, "rules"), "*.sql\n");
  await writeFile(join(root, ".gitignore"), "build\\/\n");
  await writeFile(join(root, "build/artifact.txt"), "needle\n");
  await writeFile(join(root, "keep.txt"), "needle\n");
  await writeFile(join(root, "drop.sql"), "needle\n");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  for (const mode of ["name", "content"] as const) {
    const query = mode === "name" ? "." : "needle";

    const paths = (await searchFiles(root, mode, query, false, signal())).matches.map(
      (item) => item.path,
    );

    expect(paths.filter((path) => path !== ".gitignore")).toEqual(["keep.txt"]);

    const all = (await searchFiles(root, mode, query, true, signal())).matches.map(
      (item) => item.path,
    );

    expect(all.filter((path) => path !== ".gitignore").sort()).toEqual([
      "build/artifact.txt",
      "drop.sql",
      "keep.txt",
    ]);
  }
});
