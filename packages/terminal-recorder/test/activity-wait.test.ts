import { expect, test } from "vitest";
import {
  defaultTerminalQuietMs,
  type ScreenWait,
  type ScreenWaitResult,
  type TerminalPosition,
} from "@kiteline/shared/protocol";
import { startObservation } from "./support/observation.js";

function activity(after: TerminalPosition): Extract<ScreenWait, { mode: "attention" }> {
  return { mode: "attention", after, quietMs: defaultTerminalQuietMs };
}

test("a single output can wake a wait with two current records and an independent ordinary notice", async () => {
  const { model, write } = await startObservation();
  const before = model.position();
  const waiting = model.wait(activity(before), Date.now() + 1000);

  await write(
    "\x1b]7501;state=blocked:app=worker\x07\x1b]7501;state=blocked:id=child\x07\x1b]9;Check the plan\x07",
  );

  const result = await waiting;

  expect(result).toMatchObject({
    reason: "report",
    record: { id: "child", state: "blocked" },
    notice: { body: "Check the plan" },
    snapshot: {
      programStatus: [
        { id: "", state: "blocked" },
        { id: "child", state: "blocked" },
      ],
    },
  });

  expect(await model.wait(activity(result.snapshot.position), Date.now() + 20)).toMatchObject({
    reason: "timeout",
  });

  await write("\x1b]9;Check the plan\x07");
  const next = await model.wait(activity(result.snapshot.position), Date.now() + 1000);

  expect(next).toMatchObject({ reason: "notice", notice: { body: "Check the plan" } });
  if (result.reason === "report" && next.reason === "notice") {
    expect(next.notice.reportId).not.toBe(result.notice?.reportId);
  }
});

test("a wait can observe a transient report even when its current record has already cleared", async () => {
  const { model, write } = await startObservation();
  const before = model.position();

  await write("\x1b]7501;state=error\x07\x1b]7501;state=clear\x07");

  expect(await model.wait(activity(before), Date.now() - 1)).toMatchObject({
    reason: "report",
    record: { state: "error" },
    snapshot: { programStatus: [] },
  });

  const old = { ...before, epoch: "old" };

  expect(await model.wait(activity(old), Date.now() + 1000)).toMatchObject({ reason: "reset" });
});

test("timeout and next wait split output at the returned capture position", async () => {
  const { model, write } = await startObservation();
  const before = model.position();
  const timeout: ScreenWaitResult = await model.wait(activity(before), Date.now() - 1);

  expect(timeout).toMatchObject({ reason: "timeout", snapshot: { position: before } });

  // The first wait can still observe reports until tmux has captured its screen.
  await write("\x1b]7501;state=blocked\x07");

  expect(await model.wait(activity(timeout.snapshot.position), Date.now() + 1000)).toMatchObject({
    reason: "report",
    record: { state: "blocked" },
  });
});

test("a repeated working update wakes only after quiet, a new question wakes immediately", async () => {
  const { model, write } = await startObservation();

  await write("\x1b]7501;state=working:progress=1\x07");
  const before = model.position();

  await write("\x1b]7501;state=working:progress=50\x07");
  const quiet = await model.wait({ ...activity(before), quietMs: 20 }, Date.now() + 500);

  expect(quiet).toMatchObject({ reason: "quiet" });

  await write("\x1b]7501;state=blocked:kind=question\x07");
  const first = await model.wait(activity(quiet.snapshot.position), Date.now() + 500);

  expect(first).toMatchObject({ reason: "report", record: { kind: "question" } });

  await write("\x1b]7501;state=blocked:kind=permission\x07");

  expect(await model.wait(activity(first.snapshot.position), Date.now() + 500)).toMatchObject({
    reason: "report",
    record: { kind: "permission" },
  });
});

test("cancelled reads leave other listeners and their independent positions intact", async () => {
  const { model, write } = await startObservation();
  const before = model.position();
  const deadline = Date.now() + 1000;
  const first = model.wait(activity(before), deadline, "first");
  const second = model.wait(activity(before), deadline, "second");

  model.cancelWait("first");
  await expect(first).rejects.toMatchObject({ code: "cancelled" });

  await write("\x1b]9;Still listening\x07");
  expect(await second).toMatchObject({ reason: "notice", notice: { body: "Still listening" } });
  model.cancelWait("second");
  expect(await model.wait(activity(before), deadline, "later")).toMatchObject({ reason: "notice" });
});

test("waiting for exit ignores reports and notices while the program remains live", async () => {
  const { model, write } = await startObservation();
  const waiting = model.wait({ mode: "exit" }, Date.now() + 200);

  await write("\x1b]7501;state=done\x07\x1b]9;Check the result\x07");

  expect(await waiting).toMatchObject({
    reason: "timeout",
    snapshot: { programStatus: [{ state: "done" }] },
  });
});
