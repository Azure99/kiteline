import { expect, test } from "vitest";
import headless from "@xterm/headless";
import {
  ProgramStatusStore,
  programStatusRecordLimit,
  type TerminalNotice,
  parseProgramStatus,
  programStatusApp,
} from "@kiteline/shared/protocol";
import type { TerminalEvent } from "@kiteline/shared/protocol/ipc";
import { startObservation, type ObservationFixture } from "./support/observation.js";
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

  expect(store.snapshot().find((record) => record.id === "worker")).toMatchObject({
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

  const blocked = osc(`state=blocked:title=${base64("Question")}:msg=${base64("Continue?")}`);

  await target.write(blocked + blocked);

  expect(notices).toEqual([
    { title: "Question", body: "Continue?", state: "blocked", programId: "" },
  ]);

  await target.write(osc(`state=blocked:msg=${base64("Another question?")}`));
  expect(notices).toHaveLength(2);

  expect(notices[1]).toEqual({
    title: "",
    body: "Another question?",
    state: "blocked",
    programId: "",
  });

  await target.write(osc("state=working") + blocked);
  expect(notices).toHaveLength(3);
  await target.write(osc("state=clear"));
  expect(notices).toHaveLength(3);
  expect(target.model.programStatus.summary()).toEqual({ states: [], records: 0 });
  await target.write(blocked);
  expect(notices).toHaveLength(4);
});

test("a blocked kind change alone creates another notice", async () => {
  const { target, notices } = await model();

  await target.write(osc("state=blocked:kind=question") + osc("state=blocked:kind=permission"));
  expect(notices).toHaveLength(2);

  expect(target.model.programStatus.snapshot()).toMatchObject([
    { id: "", state: "blocked", kind: "permission" },
  ]);
});

test.each([
  { root: "working", child: "done" },
  { root: "done", child: "working" },
] as const)(
  "mixed states remain visible with root $root and child $child",
  async ({ root, child }) => {
    const { target } = await model();

    await target.write(osc(`state=${root}`) + osc(`state=${child}:id=worker`));

    expect(target.model.programStatus.summary()).toEqual({
      states: [child, root],
      records: 2,
      rootState: root,
    });

    expect(target.model.programStatus.currentReport()).toMatchObject({
      programId: "",
      state: root,
    });

    const snapshot = await target.model.observe({});

    expect("programStatus" in snapshot && snapshot.programStatus).toMatchObject([
      { id: "", state: root },
      { id: "worker", state: child },
    ]);
  },
);

test("completed children at capacity cannot evict the running main program", (): void => {
  const store = new ProgramStatusStore();

  store.apply({ id: "", state: "working" }, 1);
  const main = store.currentReport();

  for (let index = 0; index < programStatusRecordLimit; index++) {
    store.apply({ id: `worker${index}`, state: "done" }, index + 2);
  }

  const records = store.snapshot();

  expect(records).toHaveLength(programStatusRecordLimit);
  const ids = records.map((record) => record.id);

  expect(ids).not.toContain("worker0");
  expect(ids).toContain("worker1");
  expect(store.currentReport()).toEqual(main);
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

async function model(): Promise<{ target: ObservationFixture; notices: TerminalNotice[] }> {
  const notices: TerminalNotice[] = [];

  const target = await startObservation({
    cols: 80,
    rows: 5,
    notice: (notice) => notices.push(notice),
  });

  return { target, notices };
}

test("prompt/exit expire active records; alternate screen and DECSTR preserve them; RIS clears", async () => {
  const { target } = await model();

  await target.write(
    osc("state=working") +
      osc("state=blocked:id=a") +
      osc("state=done:id=b") +
      osc("state=error:id=c"),
  );

  await target.write("\x1b[?1049h\x1b[?1049l\x1b[!p");
  expect(target.model.programStatus.snapshot()).toHaveLength(4);
  await target.write("\x1b]133;A\x07");

  expect(target.model.programStatus.snapshot().map((record) => record.state)).toEqual(["error"]);

  await target.write(osc("state=working:id=d"));
  target.model.programStatus.finish("exit");
  const snapshot = await target.model.observe({});

  expect(
    "programStatus" in snapshot && snapshot.programStatus.map((record) => record.state),
  ).toEqual(["error"]);

  await target.write("\x1bc");
  expect(target.model.programStatus.snapshot()).toEqual([]);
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

    const displayLifetime = new AbortController();

    await target.model.attach(
      "retained",
      (value) => {
        snapshot = value;
      },
      (event) => live.push(event),
      displayLifetime.signal,
    );

    expect(snapshot.data.toString()).not.toContain("7501");
    await output(snapshot.data);
    await target.write("FINAL_TAIL_23" + "\x1b]7501;state=working");
    target.model.programStatus.finish("exit");
    for (const event of live) {
      if (event.type === "output") {
        await output(event.data);
      }
    }

    const observed = await target.model.observe({});

    expect("programStatus" in observed && observed.programStatus).toMatchObject([
      { id: "b", state: "done" },
    ]);

    expect(viewer.buffer.active.getLine(1)!.translateToString(true)).toBe("FINAL_TAIL_23");
    expect(notices).toHaveLength(1);
    expect(replies).toEqual([]);
    displayLifetime.abort();
  } finally {
    viewer.dispose();
  }
});

test("one read can carry independent requests with the same words and a shared program name", async (): Promise<void> => {
  const { target } = await model();
  const words: string = base64("Continue?");
  const main: string = osc(`state=blocked:app=build:msg=${words}`);
  const child: string = osc(`state=blocked:id=worker:kind=question:msg=${words}`);

  await target.write(main + child);
  const { programStatus } = target.model;
  const [root, worker] = programStatus.snapshot();

  expect(root?.reportId).toBeDefined();
  expect(worker?.reportId).not.toBe(root?.reportId);

  const selected = programStatus.currentReport();

  expect(selected).toEqual({
    state: "blocked",
    title: "",
    body: "Continue?",
    programId: "worker",
    app: "build",
    kind: "question",
    reportId: worker?.reportId,
    receivedAt: worker?.receivedAt,
  });

  await target.write(osc(`state=blocked:id=worker:kind=question:msg=${words}:progress=80`));
  expect(programStatus.currentReport()).toEqual(selected);

  await target.write(osc("state=working:id=worker") + child);
  expect(programStatus.currentReport()?.reportId).not.toBe(selected?.reportId);
  await target.write(osc("state=error:id=worker"));
  expect(programStatus.currentReport()?.reportId).toBe(root?.reportId);
});

test("the latest main report or error wins regardless of progress and repeats", (): void => {
  const store = new ProgramStatusStore();

  store.apply({ id: "", state: "working" }, 1);
  store.apply({ id: "build", state: "error", msg: "Missing compiler" }, 2);
  store.apply({ id: "", state: "working", progress: 100 }, 3);
  expect(store.currentReport()).toMatchObject({ programId: "build", body: "Missing compiler" });

  store.apply({ id: "", state: "done" }, 4);
  expect(store.currentReport()).toMatchObject({ programId: "", state: "done" });

  store.apply({ id: "", state: "working" }, 5);
  store.apply({ id: "build", state: "error", msg: "Missing compiler" }, 6);
  expect(store.currentReport()).toMatchObject({ programId: "", state: "working" });

  store.apply({ id: "build", state: "error", msg: "Missing library" }, 7);
  expect(store.currentReport()).toMatchObject({ programId: "build", body: "Missing library" });

  store.apply({ id: "", state: "idle" }, 8);
  expect(store.currentReport()?.programId).toBe("build");

  store.apply({ id: "", state: "error" }, 9);
  expect(store.currentReport()?.programId).toBe("");
  store.apply({ id: "build", state: "error", msg: "Link failed" }, 10);
  expect(store.currentReport()?.programId).toBe("build");
});

test.each(["done", "blocked"] as const)(
  "resuming after %s drops child completions but keeps questions and errors",
  (previousMainState: "done" | "blocked"): void => {
    const store = new ProgramStatusStore();
    const start = { id: "", state: "working" } as const;

    store.apply(start, 1);
    store.apply({ id: "tests", state: "done" }, 2);
    store.apply({ ...start, msg: "Publishing" }, 3);
    expect(store.snapshot().map((entry) => entry.id)).toContain("tests");
    store.apply({ id: "", state: previousMainState }, 4);
    store.apply({ id: "build", state: "error" }, 5);
    store.apply({ id: "release", state: "blocked" }, 6);
    store.apply(start, 7);

    expect(store.currentReport()?.programId).toBe("release");
    expect(store.snapshot().map((entry) => entry.id)).not.toContain("tests");
    store.finish("prompt");
    expect(store.currentReport()?.programId).toBe("build");
    store.apply({ id: "build", state: "clear" }, 8);
    expect(store.currentReport()).toBeUndefined();
  },
);

test("without a main task, running children take precedence until all have finished", (): void => {
  const store = new ProgramStatusStore();

  store.apply({ id: "build", state: "working" }, 1);
  store.apply({ id: "tests", state: "done" }, 2);
  expect(store.currentReport()?.programId).toBe("build");
  store.apply({ id: "build", state: "done" }, 3);
  expect(store.currentReport()).toMatchObject({ state: "done", programId: "build" });
  store.apply({ id: "", state: "working" }, 4);
  expect(store.currentReport()?.programId).toBe("");
  store.finish("prompt");
  expect(store.currentReport()).toBeUndefined();
});
