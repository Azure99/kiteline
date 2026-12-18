import { expect, test } from "vitest";
import { decodeOutput } from "../src/control.js";

test("tmux output restores every octal byte and preserves unescaped UTF-8", () => {
  const bytes = Buffer.from(Array.from({ length: 256 }, (_, byte) => byte));
  const escaped = [...bytes].map((byte) => "\\" + byte.toString(8).padStart(3, "0")).join("");

  expect(decodeOutput(Buffer.from(escaped))).toEqual(bytes);

  expect(decodeOutput(Buffer.from("plain\\033[31m中文e\u0301\\033[0m\\134\\012"))).toEqual(
    Buffer.from("plain\x1b[31m中文e\u0301\x1b[0m\\\n"),
  );

  expect(decodeOutput(Buffer.alloc(0))).toEqual(Buffer.alloc(0));
});

test.each([
  "\\",
  "\\1",
  "\\12",
  "\\008",
  "\\009",
  "\\800",
  "\\900",
  "\\400",
  "\\777",
  "\\x00",
  "\\ 00",
  "\\0\n0",
  Buffer.from([0x5c, 0xb1, 0xb2, 0xb3]),
])("invalid tmux escape %j keeps its recording error", (escaped) => {
  expect(() => decodeOutput(Buffer.from(escaped))).toThrow("Invalid tmux output escape");
});
