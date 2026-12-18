import { expect, test } from "vitest";
import { BytePrefix } from "@kiteline/shared/node/buffers";

test("byte prefixes keep the same first bytes across chunk boundaries", () => {
  const input = Buffer.from("abcdefghij");

  for (const chunks of [[input], [input.subarray(0, 3), input.subarray(3)]]) {
    const prefix = new BytePrefix(7);

    for (const chunk of chunks) {
      prefix.append(chunk);
    }

    expect(prefix.bytes).toEqual(Buffer.from("abcdefg"));
    expect(prefix.text()).toBe("abcdefg");
    expect(prefix.truncated).toBe(true);
    prefix.append(Buffer.from("later"));
    expect(prefix.bytes).toEqual(Buffer.from("abcdefg"));
  }
});

test("byte prefixes decode UTF-8 split across chunks and omit a truncated final character", () => {
  const input = Buffer.from("A😀中");
  const complete = new BytePrefix(input.length);

  complete.append(input.subarray(0, 3));
  complete.append(input.subarray(3));
  expect(complete.text()).toBe("A😀中");
  expect(complete.truncated).toBe(false);

  const truncated = new BytePrefix(6);

  truncated.append(input.subarray(0, 3));
  truncated.append(input.subarray(3));
  expect(truncated.bytes).toEqual(input.subarray(0, 6));
  expect(truncated.text()).toBe("A😀");
  expect(truncated.truncated).toBe(true);
});

test("empty appends preserve an empty prefix and zero budgets truncate only nonempty input", () => {
  for (const maximum of [0, 7]) {
    const prefix = new BytePrefix(maximum);

    expect(prefix.bytes).toEqual(Buffer.alloc(0));
    expect(prefix.text()).toBe("");
    prefix.append(Buffer.alloc(0));
    expect(prefix.bytes).toEqual(Buffer.alloc(0));
    expect(prefix.truncated).toBe(false);
  }

  const prefix = new BytePrefix(0);

  prefix.append(Buffer.from("a"));
  expect(prefix.bytes).toEqual(Buffer.alloc(0));
  expect(prefix.text()).toBe("");
  expect(prefix.truncated).toBe(true);
});

test("filling a prefix exactly is complete until another nonempty append", () => {
  const prefix = new BytePrefix(3);

  prefix.append(Buffer.from("a"));
  prefix.append(Buffer.from("bc"));
  expect(prefix.text()).toBe("abc");
  expect(prefix.truncated).toBe(false);
  prefix.append(Buffer.alloc(0));
  expect(prefix.text()).toBe("abc");
  expect(prefix.truncated).toBe(false);
  prefix.append(Buffer.from("d"));
  expect(prefix.text()).toBe("abc");
  expect(prefix.truncated).toBe(true);
});

test("appending copies input before it can be reused", () => {
  const prefix = new BytePrefix(8);
  const input = Buffer.from("ab");

  prefix.append(input);
  input.fill("c");
  expect(prefix.text()).toBe("ab");
  prefix.append(input);
  input.fill("d");
  expect(prefix.text()).toBe("abcc");
});

test("text can be read between appends without changing the retained prefix", () => {
  const prefix = new BytePrefix(8);

  prefix.append(Buffer.from("A"));
  expect(prefix.text()).toBe("A");
  prefix.append(Buffer.from("😀"));
  expect(prefix.text()).toBe("A😀");
  expect(prefix.bytes).toEqual(Buffer.from("A😀"));
  expect(prefix.text()).toBe("A😀");
  prefix.append(Buffer.from("中"));
  expect(prefix.text()).toBe("A😀中");
  expect(prefix.truncated).toBe(false);
});
