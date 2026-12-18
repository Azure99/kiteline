import { expect, test } from "vitest";
import { ComposeDrafts } from "../src/terminal/compose-drafts";
import { insertAttachments } from "../src/terminal/compose-files";

const target = { deviceId: "device", workspaceId: "workspace", sessionId: "session" };

interface InsertionCase {
  name: string;
  text: string;
  selection: [number, number];
  expected: string;
  caret: number;
}

const insertions: InsertionCase[] = [
  { name: "empty draft", text: "", selection: [0, 0], expected: "P ", caret: 2 },
  { name: "start of first line", text: "bar", selection: [0, 0], expected: "P bar", caret: 2 },
  { name: "start of later line", text: "a\nb", selection: [2, 2], expected: "a\nP b", caret: 4 },
  { name: "after a space", text: "foo bar", selection: [4, 4], expected: "foo P bar", caret: 6 },
  { name: "before a space", text: "foo bar", selection: [3, 3], expected: "foo P bar", caret: 6 },
  { name: "between spaces", text: "foo  bar", selection: [4, 4], expected: "foo P bar", caret: 6 },
  { name: "after newline", text: "x\n", selection: [2, 2], expected: "x\nP ", caret: 4 },
  {
    name: "before newline",
    text: "foo\nbar",
    selection: [3, 3],
    expected: "foo P \nbar",
    caret: 6,
  },
  { name: "after tab", text: "foo\tbar", selection: [4, 4], expected: "foo\tP bar", caret: 6 },
  { name: "before tab", text: "foo\tbar", selection: [3, 3], expected: "foo P\tbar", caret: 6 },
  {
    name: "end of selection",
    text: "alpha beta gamma",
    selection: [6, 10],
    expected: "alpha beta P gamma",
    caret: 13,
  },
];

test.each(insertions)("attachment whitespace at $name", ({ text, selection, expected, caret }) => {
  const draft = new ComposeDrafts().get(target);

  draft.setOpen(true);
  draft.setText(text, selection);
  insertAttachments(draft, ["P"]);
  expect(draft.snapshot().text).toBe(expected);
  expect(draft.selection).toEqual([caret, caret]);
});

test.each(["", "xyz", "xyz ", "xyz\n"])("closed compose appends to %j", (text) => {
  const draft = new ComposeDrafts().get(target);

  draft.setText(text, [0, 0]);
  insertAttachments(draft, ["P"]);
  const expected = text + (text && !/\s$/.test(text) ? " " : "") + "P ";

  expect(draft.snapshot().text).toBe(expected);
  expect(draft.selection).toEqual([expected.length, expected.length]);
});

test("one batch, a later batch and retry receipts have one separating space", () => {
  const draft = new ComposeDrafts().get(target);

  draft.setOpen(true);
  insertAttachments(draft, ["P1", "P2"]);
  expect(draft.snapshot().text).toBe("P1 P2 ");
  insertAttachments(draft, ["P3"]);
  expect(draft.snapshot().text).toBe("P1 P2 P3 ");
  insertAttachments(draft, ["P4"]);
  expect(draft.snapshot().text).toBe("P1 P2 P3 P4 ");
  expect(draft.selection).toEqual([12, 12]);
});

test("an empty receipt leaves its draft and other terminals unchanged", () => {
  const drafts = new ComposeDrafts();
  const draft = drafts.get(target);
  const other = drafts.get({ ...target, sessionId: "other" });

  other.setText("another draft", [3, 3]);
  draft.setText("keep selected", [0, 4]);
  insertAttachments(draft, []);
  expect(draft.snapshot().text).toBe("keep selected");
  expect(draft.selection).toEqual([0, 4]);
  expect(other.snapshot().text).toBe("another draft");
  expect(other.selection).toEqual([3, 3]);
});
