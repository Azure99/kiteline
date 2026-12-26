import { expect, test } from "vitest";
import type { TerminalNotice } from "@kiteline/shared/protocol";
import { terminalNotice, limitTerminalNotice } from "../src/notice.js";
import { startObservation } from "./support/observation.js";

test("program status notices remove only direction controls", () => {
  const title = "\uFEFF\u200B中";
  const body = "😀中";

  const notice = limitTerminalNotice({
    title: "\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069" + title,
    body,
    state: "blocked",
  });

  expect(notice).toEqual({ title, body, state: "blocked" });
});

test("OSC 777 marks only fields exceeding their UTF-8 limit after cleaning", () => {
  const titlePrefix = "中".repeat(63);
  const bodyPrefix = "😀".repeat(511);
  const title = titlePrefix + "文";
  const body = bodyPrefix + "🙂";

  expect(Buffer.byteLength(title)).toBe(192);
  expect(Buffer.byteLength(body)).toBe(2048);

  expect(terminalNotice(777, `notify;\u202e${title};${body}0`)).toEqual({
    title,
    body: bodyPrefix + "…",
  });

  expect(terminalNotice(777, `notify;${title}0;\u2066${body}`)).toEqual({
    title: titlePrefix + "…",
    body,
  });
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

test("tmux receives fragmented reports without any display attachment", async () => {
  const reports: TerminalNotice[] = [];

  const model = await startObservation({
    cols: 80,
    rows: 24,
    notice: (report) => reports.push(report),
  });

  try {
    const bytes = Buffer.from(
      `before\x1b]9;123\x07\x1b]777;notify;Build;Done;next\x1b\\\x1b]7501;state=blocked:msg=${base64("确认")}\x07after`,
    );

    const split = bytes.indexOf("notify") + 1;

    await model.write(bytes.subarray(0, split));
    await model.write(bytes.subarray(split));

    expect(reports).toEqual([
      { title: "", body: "123" },
      { title: "Build", body: "Done;next" },
      { title: "", body: "确认", state: "blocked" },
    ]);

    expect((await model.observe({})).screen[0]?.text).toBe("beforeafter");
  } finally {
    await model.dispose();
  }
});

test("new root done/error appearances notify while child done/error remain current state only", async () => {
  const notices: TerminalNotice[] = [];

  const model = await startObservation({
    cols: 80,
    rows: 24,
    notice: (report) => notices.push(report),
  });

  try {
    await model.write(
      Buffer.from("\x1b]7501;state=done:id=child-done\x07\x1b]7501;state=error:id=child-error\x07"),
    );

    const children = await model.observe({});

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

    await model.write(Buffer.from(reports.map((report) => `\x1b]7501;${report}\x07`).join("")));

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
