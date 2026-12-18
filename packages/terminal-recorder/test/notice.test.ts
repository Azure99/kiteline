import { expect, test } from "vitest";
import type { TerminalNotice } from "@kiteline/shared/protocol";
import { terminalNotice, limitTerminalNotice } from "../src/notice.js";
import { Model } from "../src/model.js";

test("notice text removes only direction controls and keeps complete UTF-8 prefixes", () => {
  const title = "\uFEFF\u200B" + "中".repeat(100);
  const body = "😀".repeat(511) + "中END";

  const notice = limitTerminalNotice({
    title: "\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069" + title,
    body,
    state: "blocked",
  });

  expect(notice).toEqual({
    title: "\uFEFF\u200B" + "中".repeat(62),
    body: "😀".repeat(511) + "中E",
    state: "blocked",
  });

  expect(Buffer.byteLength(notice.title)).toBe(192);
  expect(Buffer.byteLength(notice.body)).toBe(2048);
});

test("OSC parsing returns direction-free notification text within its UTF-8 limits", () => {
  const notice = terminalNotice(777, `notify;\u202e${"中".repeat(100)};\u2066${"x".repeat(3000)}`);

  expect(notice).toEqual({ title: "中".repeat(64), body: "x".repeat(2048) });
});

const base64 = (text: string) => Buffer.from(text).toString("base64");

test.each(["2;text", "123;message", "90;x", "12345"])(
  "ordinary OSC 9 notifications preserve %s",
  (body) => {
    expect(terminalNotice(9, body)).toEqual({ title: "", body });
  },
);

test.each(["4", "4;1;50", "9", "9;/home/user/project", "12", "12;prompt"])(
  "OSC 9 ignores the ConEmu control body %s",
  (body) => {
    expect(terminalNotice(9, body)).toBeUndefined();
  },
);

test("OSC 777 notifications preserve titles and semicolons", () => {
  expect(terminalNotice(777, "notify;Build;Done;next")).toEqual({
    title: "Build",
    body: "Done;next",
  });

  expect(terminalNotice(777, "notify;;")).toEqual({ title: "", body: "" });
  expect(terminalNotice(777, "other;Build;Done")).toBeUndefined();
  expect(terminalNotice(777, "notify;Build")).toBeUndefined();
});

test("headless Model receives fragmented reports without any display attachment", async () => {
  const reports: TerminalNotice[] = [];
  const faults: Error[] = [];

  const model = new Model(
    { cols: 80, rows: 24, historyLines: 100 },
    {
      fault: (error) => faults.push(error),
      backlogChanged: () => {},
      notice: (report) => reports.push(report),
    },
  );

  try {
    const bytes = Buffer.from(
      `before\x1b]9;123\x07\x1b]777;notify;Build;Done;next\x1b\\\x1b]7501;state=blocked:msg=${base64("确认")}\x07after`,
    );

    for (const byte of bytes) {
      model.output(Buffer.from([byte]));
    }

    await model.ordered(() => {});

    expect(reports).toEqual([
      { title: "", body: "123" },
      { title: "Build", body: "Done;next" },
      { title: "", body: "确认", state: "blocked" },
    ]);

    expect(model.terminal.buffer.active.getLine(0)?.translateToString(true)).toBe("beforeafter");
    expect(faults).toEqual([]);
  } finally {
    await model.dispose();
  }
});

test("new root done/error appearances notify while child done/error remain current state only", async () => {
  const notices: TerminalNotice[] = [];

  const model = new Model(
    { cols: 80, rows: 24, historyLines: 100 },
    {
      fault: (error) => {
        throw error;
      },
      backlogChanged: () => {},
      notice: (notice) => notices.push(notice),
    },
  );

  try {
    model.output(
      Buffer.from("\x1b]7501;state=done:id=child-done\x07\x1b]7501;state=error:id=child-error\x07"),
    );

    await model.ordered(() => {});
    const children = await model.observe({}, false);

    expect("programStatus" in children && children.programStatus).toMatchObject([
      { id: "child-done", state: "done" },
      { id: "child-error", state: "error" },
    ]);

    expect(notices).toEqual([]);

    const reports = [
      `state=done:title=${base64("Finished")}`,
      `state=done:title=${base64("Finished")}`,
      `state=error:msg=${base64("Failed")}`,
      `state=error:msg=${base64("Failed")}`,
      `state=error:msg=${base64("New failure")}`,
      `state=blocked:id=worker:msg=${base64("Approve?")}`,
    ];

    model.output(Buffer.from(reports.map((report) => `\x1b]7501;${report}\x07`).join("")));
    await model.ordered(() => {});

    expect(notices).toEqual([
      { title: "Finished", body: "", state: "done" },
      { title: "", body: "Failed", state: "error" },
      { title: "", body: "New failure", state: "error" },
      { title: "", body: "Approve?", state: "blocked" },
    ]);
  } finally {
    await model.dispose();
  }
});
