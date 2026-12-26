import { expect, test } from "vitest";
import headless from "@xterm/headless";
import {
  ProgramStatusStore,
  parseProgramStatus,
  programStatusApp,
} from "@kiteline/shared/protocol";
import type { TerminalEvent } from "@kiteline/shared/protocol/ipc";
import { startObservation } from "./support/observation.js";
import type { Snapshot } from "../src/capture.js";

const osc = (body: string) => `\x1b]7501;${body}\x1b\\`;
const base64 = (text: string) => Buffer.from(text).toString("base64");

test("reports replace whole records, resolve ancestor app and clear path subtrees", () => {
  const store = new ProgramStatusStore();

  for (const [index, body] of [
    "state=idle:app=build",
    `state=blocked:id=worker:kind=question:progress=40:msg=${base64("Approve?")}`,
    "state=done:id=worker/test",
    "state=working:id=worker2",
  ].entries()) {
    store.apply(parseProgramStatus(body)!, index + 1);
  }

  expect(store.summary()).toEqual({
    states: ["working", "done", "blocked", "idle"],
    records: 4,
    rootState: "idle",
  });

  const child = store.snapshot().find((record) => record.id === "worker")!;

  expect(programStatusApp(child, store.snapshot())).toBe("build");
  expect(child.app).toBeUndefined();
  store.apply(parseProgramStatus("state=working:id=worker")!, 5);

  expect(store.snapshot().find((record) => record.id === "worker")).toEqual({
    id: "worker",
    state: "working",
  });

  store.apply(parseProgramStatus("state=clear:id=worker")!, 6);
  expect(store.snapshot().map((record) => record.id)).toEqual(["", "worker2"]);
  store.apply(parseProgramStatus("state=clear")!, 7);
  expect(store.summary()).toEqual({ states: [], records: 0 });
});

test("unknown and malformed fields have protocol semantics and invalid text rejects atomically", () => {
  expect(
    parseProgramStatus(
      `state=working:garbage:bad=has space:app=any-tool:id=parent/child: state = blocked :title=${base64("测试")}:msg=${base64("Approve?").replace(/=+$/, "")}`,
    ),
  ).toEqual({
    id: "parent/child",
    state: "blocked",
    app: "any-tool",
    title: "测试",
    msg: "Approve?",
  });

  expect(parseProgramStatus("?")).toBeUndefined();
  expect(parseProgramStatus("state=future")).toBeUndefined();

  expect(
    parseProgramStatus("state=blocked:unknown=ok:bad pair:kind=future:app=bad/path:progress=101"),
  ).toEqual({ id: "", state: "blocked" });

  expect(parseProgramStatus("state=working:state=done:kind=permission:progress=3")).toEqual({
    id: "",
    state: "done",
  });

  for (const invalid of [
    "msg=a",
    "msg=YQ=",
    "msg=/w==",
    `msg=${base64("line\nbreak")}`,
    "id=bad//path",
    "id=bad%path",
    `id=${"x/".repeat(8)}x`,
    `id=${"x".repeat(33)}`,
    `app=${"a".repeat(33)}`,
    `title=${base64("a".repeat(193))}`,
    `msg=${base64("a".repeat(2049))}`,
    `${"x".repeat(17)}=y`,
    `unknown=${"x".repeat(4096)}`,
  ]) {
    expect(
      parseProgramStatus(`state=done:${invalid}:msg=${base64("later")}`),
      invalid,
    ).toBeUndefined();
  }
});

test("blocked notices follow new appearances and survive later record changes", async () => {
  const { target, notices } = await model();

  try {
    const blocked = osc(`state=blocked:title=${base64("Question")}:msg=${base64("Continue?")}`);

    await target.write(blocked + blocked);
    expect(notices).toEqual([{ title: "Question", body: "Continue?", state: "blocked" }]);
    await target.write(osc(`state=blocked:msg=${base64("Another question?")}`));
    expect(notices).toHaveLength(2);
    expect(notices[1]).toEqual({ title: "", body: "Another question?", state: "blocked" });
    await target.write(osc("state=working") + blocked);
    expect(notices).toHaveLength(3);
    await target.write(osc("state=clear"));
    expect(notices).toHaveLength(3);
    expect(target.programStatus.summary()).toEqual({ states: [], records: 0 });
    await target.write(blocked);
    expect(notices).toHaveLength(4);
  } finally {
    await target.dispose();
  }
});

test("a blocked kind change alone creates another notice", async () => {
  const { target, notices } = await model();

  try {
    await target.write(osc("state=blocked:kind=question") + osc("state=blocked:kind=permission"));
    expect(notices).toHaveLength(2);

    expect(target.programStatus.snapshot()).toEqual([
      { id: "", state: "blocked", kind: "permission" },
    ]);
  } finally {
    await target.dispose();
  }
});

test.each([
  { root: "working", child: "done" },
  { root: "done", child: "working" },
] as const)(
  "mixed states remain visible with root $root and child $child",
  async ({ root, child }) => {
    const { target } = await model();

    try {
      await target.write(osc(`state=${root}`) + osc(`state=${child}:id=worker`));

      expect(target.programStatus.summary()).toEqual({
        states: [child, root],
        records: 2,
        rootState: root,
      });

      const snapshot = await target.observe({});

      expect("programStatus" in snapshot && snapshot.programStatus).toEqual([
        { id: "", state: root },
        { id: "worker", state: child },
      ]);
    } finally {
      await target.dispose();
    }
  },
);

test("record eviction removes the earliest appearance, including the root, at the 256-record cap", () => {
  const store = new ProgramStatusStore();

  for (let index = 0; index < 256; index++) {
    store.apply({ id: index === 0 ? "" : `worker${index}`, state: "working" }, index + 1);
  }

  store.apply({ id: "", state: "done" }, 257);
  store.apply({ id: "new", state: "idle" }, 258);
  expect(store.snapshot()).toHaveLength(256);
  expect(store.snapshot().some((record) => record.id === "worker1")).toBe(false);
  expect(store.snapshot().some((record) => record.id === "")).toBe(true);
});

test("record order follows state changes; repeated reports and text updates keep their place", () => {
  const store = new ProgramStatusStore();

  store.apply({ id: "", state: "blocked", msg: "Choose" }, 1);
  store.apply({ id: "worker", state: "working", msg: "Tests 1/2" }, 2);
  store.apply({ id: "finished", state: "done" }, 3);
  store.apply({ id: "worker", state: "working", msg: "Tests 2/2" }, 4);
  store.apply({ id: "", state: "blocked", msg: "Choose" }, 5);
  expect(store.snapshot().map((record) => record.id)).toEqual(["", "worker", "finished"]);
  expect(store.snapshot()[1]?.msg).toBe("Tests 2/2");
  store.apply({ id: "worker", state: "done" }, 6);
  expect(store.snapshot().map((record) => record.id)).toEqual(["", "finished", "worker"]);
});

test("changed blocked fields move the record; working updates and repeats do not", () => {
  const store = new ProgramStatusStore();

  store.apply({ id: "", state: "blocked", kind: "question", msg: "Q1" }, 1);
  store.apply({ id: "w", state: "working", msg: "1/2" }, 2);
  store.apply({ id: "w", state: "working", msg: "2/2", progress: 90 }, 3);
  expect(store.snapshot().map((record) => record.id)).toEqual(["", "w"]);
  expect(store.summary().states).toEqual(["working", "blocked"]);
  store.apply({ id: "", state: "blocked", kind: "permission", msg: "Run rm -rf build?" }, 4);
  expect(store.snapshot().map((record) => record.id)).toEqual(["w", ""]);
  expect(store.summary().states).toEqual(["blocked", "working"]);
});

async function model() {
  const notices: unknown[] = [];

  const target = await startObservation({
    cols: 80,
    rows: 5,
    notice: (notice) => notices.push(notice),
  });

  return { target, notices };
}

test("prompt/exit expire active records; alternate screen and DECSTR preserve them; RIS clears", async () => {
  const { target } = await model();

  try {
    await target.write(
      osc("state=working") +
        osc("state=blocked:id=a") +
        osc("state=done:id=b") +
        osc("state=error:id=c"),
    );

    await target.write("\x1b[?1049h\x1b[?1049l\x1b[!p");
    expect(target.programStatus.snapshot()).toHaveLength(4);
    await target.write("\x1b]133;A\x07");

    expect(target.programStatus.snapshot().map((record) => record.state)).toEqual([
      "done",
      "error",
    ]);

    await target.write(osc("state=working:id=d"));
    target.finishProgramStatus();
    const snapshot = await target.observe({});

    expect(
      "programStatus" in snapshot && snapshot.programStatus.map((record) => record.state),
    ).toEqual(["done", "error"]);

    await target.write("\x1bc");
    expect(target.programStatus.snapshot()).toEqual([]);
  } finally {
    await target.dispose();
  }
});

test("screen recovery and final output stay separate from JSON program status", async () => {
  const { target, notices } = await model();
  const viewer = new headless.Terminal({ cols: 80, rows: 5, allowProposedApi: true });
  const replies: string[] = [];

  viewer.onData((data) => replies.push(data));
  const live: TerminalEvent[] = [];
  let snapshot!: Snapshot;

  const output = (data: string | Uint8Array) =>
    new Promise<void>((resolve) => viewer.write(data, resolve));

  try {
    await target.write(
      osc("?") + osc("state=blocked:id=a:kind=question") + osc("state=done:id=b") + "BEFORE\r\n",
    );

    const detach = await target.attach(
      "retained",
      (value) => {
        snapshot = value;
      },
      (event) => live.push(event),
      new AbortController().signal,
    );

    expect(snapshot.data.toString()).not.toContain("7501");
    await output(snapshot.data);
    await target.write("FINAL_TAIL_23" + "\x1b]7501;state=working");
    target.finishProgramStatus();
    for (const event of live) {
      if (event.type === "output") {
        await output(event.data);
      }
    }

    const observed = await target.observe({});

    expect("programStatus" in observed && observed.programStatus).toEqual([
      { id: "b", state: "done" },
    ]);

    expect(viewer.buffer.active.getLine(1)!.translateToString(true)).toBe("FINAL_TAIL_23");
    expect(notices).toHaveLength(1);
    expect(replies).toEqual([]);
    detach();
  } finally {
    viewer.dispose();
    await target.dispose();
  }
});
