import { afterEach, expect, test } from "vitest";
import { Terminal, type ILink, type ILinkProvider } from "@xterm/xterm";
import { terminalFileLinks, terminalFileTarget } from "../src/terminal/file-links";

const terminals: Terminal[] = [];

afterEach(() => {
  for (const terminal of terminals.splice(0)) {
    terminal.dispose();
  }
});

async function createTerminal(text: string, cols = 100): Promise<Terminal> {
  const terminal = new Terminal({ cols, rows: 10 });

  terminals.push(terminal);
  await new Promise<void>((resolve) => terminal.write(text, resolve));

  return terminal;
}

function readLinks(provider: ILinkProvider, row = 1): Promise<ILink[]> {
  return new Promise((resolve) => provider.provideLinks(row, (links) => resolve(links ?? [])));
}

test("terminal paths use the source workspace root and only consume the line suffix", () => {
  for (const value of [
    "src/main.ts:61:3",
    "./src/main.ts:61",
    "/work/app/src/main.ts:61",
    "file:///work/app/src/main.ts:61",
  ]) {
    expect(terminalFileTarget(value, "/work/app")).toEqual({ path: "src/main.ts", line: 61 });
  }

  expect(terminalFileTarget("./README", "C:\\work\\app")).toEqual({
    path: "README",
    line: undefined,
  });

  expect(terminalFileTarget("src/中文 文件.ts:12", "/work/app")).toEqual({
    path: "src/中文 文件.ts",
    line: 12,
  });

  expect(terminalFileTarget("file://localhost/work/app/a/../main.ts:2", "/work/app")).toEqual({
    path: "main.ts",
    line: 2,
  });
});

test("unsupported paths and invalid line suffixes do not produce a file action", () => {
  for (const value of [
    "word",
    "../main.ts",
    "/work/application/main.ts",
    "~/main.ts",
    "C:\\work\\app\\main.ts",
    "file://remote/work/app/main.ts",
    "src/main.ts:0",
    "src/main.ts:1.5",
    "src/main.ts:999999999999999999",
    "src/main.ts\nother.ts",
    "file:///work/app/a%0Ab.ts",
  ]) {
    expect(terminalFileTarget(value, "/work/app"), value).toBeUndefined();
  }
});

test.each([
  ["./diagnostic-target.txt:3:8:prefix TARGET 中文 line", "./diagnostic-target.txt:3:8"],
  ["./diagnostic-target.txt:3:8:中文正文", "./diagnostic-target.txt:3:8"],
  ["./diagnostic-target.txt:3:中文正文", "./diagnostic-target.txt:3"],
])("desktop diagnostic output links only the file location: %s", async (output, location) => {
  const terminal = await createTerminal(output);
  const opened: unknown[] = [];

  const provider = terminalFileLinks(
    terminal,
    "/work/app",
    (target) => opened.push(target),
    () => {},
    () => {},
  );

  const links = await readLinks(provider);

  expect(links).toHaveLength(1);
  const link = links[0]!;

  expect(link.text).toBe(location);

  expect(link.range).toEqual({
    start: { x: 1, y: 1 },
    end: { x: location.length, y: 1 },
  });

  link.activate({ ctrlKey: false, metaKey: false } as MouseEvent, link.text);
  expect(opened).toEqual([]);
  link.activate({ ctrlKey: true, metaKey: false } as MouseEvent, link.text);
  expect(opened).toEqual([{ path: "diagnostic-target.txt", line: 3 }]);
  expect(terminalFileTarget(output, "/work/app")).toBeUndefined();
});

test.each([
  { cols: 100, end: { x: 27, y: 1 } },
  { cols: 26, end: { x: 1, y: 2 } },
])("standalone locations retain their column suffix at $cols columns", async ({ cols, end }) => {
  const location = "./diagnostic-target.txt:3:8";
  const terminal = await createTerminal(location, cols);
  const opened: unknown[] = [];

  const provider = terminalFileLinks(
    terminal,
    "/work/app",
    (target) => opened.push(target),
    () => {},
    () => {},
  );

  for (let row = 1; row <= end.y; row++) {
    const links = await readLinks(provider, row);

    expect(links).toHaveLength(1);
    expect(links[0]!.text).toBe(location);
    expect(links[0]!.range).toEqual({ start: { x: 1, y: 1 }, end });
    links[0]!.activate({ ctrlKey: true, metaKey: false } as MouseEvent, location);
  }

  expect(opened).toEqual(
    Array.from({ length: end.y }, () => ({ path: "diagnostic-target.txt", line: 3 })),
  );
});

test("a diagnostic link spans wrapped terminal rows and excludes the following body", async () => {
  const terminal = await createTerminal("./diagnostic-target.txt:3:8:prefix TARGET 中文 line", 20);

  const provider = terminalFileLinks(
    terminal,
    "/work/app",
    () => {},
    () => {},
    () => {},
  );

  for (const row of [1, 2]) {
    const links = await readLinks(provider, row);

    expect(links).toHaveLength(1);
    expect(links[0]!.text).toBe("./diagnostic-target.txt:3:8");

    expect(links[0]!.range).toEqual({
      start: { x: 1, y: 1 },
      end: { x: 7, y: 2 },
    });
  }

  expect(await readLinks(provider, 3)).toEqual([]);
});

test("desktop file links keep the existing invalid-path boundaries", async () => {
  for (const output of [
    "./diagnostic-target.txt:3:0",
    "./diagnostic-target.txt:0:8:prefix TARGET 中文 line",
    "./diagnostic-target.txt:1.5:8:prefix TARGET 中文 line",
    "./diagnostic-target.txt:999999999999999999:8:prefix TARGET 中文 line",
    "../diagnostic-target.txt:3:8:prefix TARGET 中文 line",
    "C:/work/app/diagnostic-target.txt:3:8:prefix TARGET 中文 line",
    "C:\\work\\app\\diagnostic-target.txt:3:8:prefix TARGET 中文 line",
    "bad?./diagnostic-target.txt:3:8:prefix TARGET 中文 line",
  ]) {
    const terminal = await createTerminal(output);

    const provider = terminalFileLinks(
      terminal,
      "/work/app",
      () => {},
      () => {},
      () => {},
    );

    expect(await readLinks(provider), output).toEqual([]);
  }
});
