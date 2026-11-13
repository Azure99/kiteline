import { expect, test } from "vitest";
import type { TerminalNotice } from "@kiteline/shared/protocol";
import { terminalNotice } from "../src/notice.js";
import { Model } from "../src/model.js";

const base64 = (text: string) => Buffer.from(text).toString("base64");

test.each(["2;text", "123;message", "90;x", "12345"])(
  "ordinary OSC 9 notifications preserve %s",
  (body) => {
    expect(terminalNotice(9, body)).toEqual({ title: "", body, blocked: false });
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
    blocked: false,
  });
  expect(terminalNotice(777, "notify;;")).toEqual({ title: "", body: "", blocked: false });
  expect(terminalNotice(777, "other;Build;Done")).toBeUndefined();
  expect(terminalNotice(777, "notify;Build")).toBeUndefined();
});

test("headless Model receives fragmented reports without any display attachment", async () => {
  const reports: TerminalNotice[] = [],
    faults: Error[] = [];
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
    for (const byte of bytes) model.output(Buffer.from([byte]));
    await model.ordered(() => {});
    expect(reports).toEqual([
      { title: "", body: "123", blocked: false },
      { title: "Build", body: "Done;next", blocked: false },
      { title: "", body: "确认", blocked: true },
    ]);
    expect(model.terminal.buffer.active.getLine(0)?.translateToString(true)).toBe("beforeafter");
    expect(faults).toEqual([]);
  } finally {
    await model.dispose();
  }
});
