import { assert, expect, test } from "vitest";
import {
  parseScreenWait,
  maxTerminalTimeoutMs,
  type ProgramState,
  type ScreenWaitResult,
  type TerminalPosition,
} from "@kiteline/shared/protocol";
import { waitForProgramState } from "@kiteline/shared/node/cli";
import { startObservation } from "./support/observation.js";
import type { Model } from "../src/model.js";

const osc = (body: string) => `\x1b]7501;${body}\x1b\\`;

function wait(
  target: Model,
  states: ProgramState[],
  after?: TerminalPosition,
  timeoutMs = 100,
): ReturnType<Model["wait"]> {
  return target.wait({ mode: "state", states, after }, Date.now() + timeoutMs);
}

function expectAppearance(
  result: ScreenWaitResult,
  { state, after }: { state: ProgramState; after: TerminalPosition },
): number {
  assert(result.reason === "matched");
  expect(result.record).toMatchObject({ id: "", state });
  expect(result.snapshot.position.epoch).toBe(after.epoch);
  expect(result.record.appearanceSeq).toBeGreaterThan(after.seq);
  expect(result.record.appearanceSeq).toBeLessThanOrEqual(result.snapshot.position.seq);

  return result.record.appearanceSeq;
}

test("state waits validate and deduplicate a nonempty state set", () => {
  expect(parseScreenWait({ mode: "state", states: ["done", "error", "done"] })).toEqual({
    mode: "state",
    states: ["done", "error"],
    after: undefined,
    tail: undefined,
    attrs: undefined,
  });

  for (const states of [undefined, [], "done", ["clear"], ["done", 1]]) {
    expect(() => parseScreenWait({ mode: "state", states })).toThrow(/states/);
  }
});

test("history returns the latest matching appearance even after clear", async () => {
  const { model: target, write } = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  const before = (await target.observe({})).position;

  await write(osc("state=done") + osc("state=error") + osc("state=clear"));
  const result = await wait(target, ["error", "done"], before);

  const errorSeq = expectAppearance(result, { state: "error", after: before });

  expect(result.snapshot).toMatchObject({ position: target.position(), programStatus: [] });

  const done = await wait(target, ["done"], before);
  const doneSeq = expectAppearance(done, { state: "done", after: before });

  expect(doneSeq).toBeLessThanOrEqual(errorSeq);

  const after = (await target.observe({})).position;

  expect((await wait(target, ["done", "error"], after, 1)).reason).toBe("timeout");
});

test("no-after checks current records then returns the latest new transient match", async () => {
  const { model: target, write } = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  await write(osc("state=done"));

  expect(await wait(target, ["error", "done"])).toMatchObject({
    reason: "matched",
    record: { state: "done", appearanceSeq: target.position().seq },
  });

  await write(osc("state=clear"));
  const cleared = target.position();
  const pending = wait(target, ["done", "error"]);

  await write(osc("state=done") + osc("state=error") + osc("state=clear"));

  const matched = await pending;

  expectAppearance(matched, { state: "error", after: cleared });
  expect(matched.snapshot.programStatus).toEqual([]);

  expect((await wait(target, ["done"], undefined, 1)).reason).toBe("timeout");
});

test("a matched snapshot resumes after the last blocked/done appearance", async () => {
  const { model: target, write } = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  const before = target.position();
  const reports = osc("state=blocked") + osc("state=done") + osc("state=clear");

  await write(reports);
  const first = await wait(target, ["blocked", "done"], before);

  expectAppearance(first, { state: "done", after: before });
  expect(first.snapshot).toMatchObject({ position: target.position(), programStatus: [] });

  const pending = wait(target, ["blocked", "done"], first.snapshot.position);

  await write(reports);
  const second = await pending;

  expectAppearance(second, { state: "done", after: first.snapshot.position });
  expect(second.snapshot).toMatchObject({ position: target.position(), programStatus: [] });
});

test("history chooses the latest match across output batches", async () => {
  const { model: target, write } = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  const before = target.position();

  await write(osc("state=error"));
  const errorBoundary = target.position();

  await write(osc("state=done") + osc("state=clear"));

  const result = await wait(target, ["done", "error"], before);

  expectAppearance(result, { state: "done", after: errorBoundary });
});

test("state waits only match root records while snapshots retain child reports", async () => {
  const { model: target, write } = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  const before = (await target.observe({})).position;

  await write(osc("state=blocked:id=child/grand") + osc("state=blocked:id=child"));
  expect((await wait(target, ["blocked"], before, 1)).reason).toBe("timeout");
  expect((await wait(target, ["blocked"], undefined, 1)).reason).toBe("timeout");
  await write(osc("state=blocked"));

  expect(await wait(target, ["blocked"], before)).toMatchObject({
    reason: "matched",
    record: { id: "" },
    snapshot: {
      programStatus: [
        { id: "child/grand", state: "blocked" },
        { id: "child", state: "blocked" },
        { id: "", state: "blocked" },
      ],
    },
  });

  expect(await wait(target, ["blocked"])).toMatchObject({
    reason: "matched",
    record: { id: "" },
  });
});

test("a retained state match takes precedence over an expired deadline", async () => {
  const { model: target, write } = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  const before = target.position();

  await write(Buffer.from(osc("state=done")));

  const result = await target.wait(
    { mode: "state", states: ["done"], after: before },
    Date.now() - 1,
  );

  expectAppearance(result, { state: "done", after: before });
});

test("repeated reports keep the current record's original appearance position", async () => {
  const { model: target, write } = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  await write(osc("state=done"));
  const appearedAt = target.position();

  await write("later output");
  const later = target.position();

  await write(osc("state=done"));
  expect(later.seq).toBeGreaterThan(appearedAt.seq);
  expect(target.position().seq).toBeGreaterThan(later.seq);

  expect(await wait(target, ["done"])).toMatchObject({
    reason: "matched",
    record: { state: "done", appearanceSeq: appearedAt.seq },
    snapshot: { position: target.position() },
  });
});

test.each(["clear", "prompt", "RIS"])(
  "%s clears current records without deleting same-epoch history",
  async (clear) => {
    const { model: target, write } = await startObservation({
      cols: 80,
      rows: 3,
      historyLines: 10,
    });

    const before = (await target.observe({})).position;

    await write(osc("state=blocked"));
    const blocked = target.position();

    let clearSequence: string;

    if (clear === "clear") {
      clearSequence = osc("state=clear");
    } else if (clear === "prompt") {
      clearSequence = "\x1b]133;A\x07";
    } else {
      clearSequence = "\x1bc";
    }

    await write(clearSequence);

    expect(await wait(target, ["blocked"], before)).toMatchObject({
      reason: "matched",
      record: { state: "blocked", appearanceSeq: blocked.seq },
      snapshot: { programStatus: [] },
    });
  },
);

test("256 appearances are retained independently of current-record count and repetitions", async () => {
  const { model: target, write } = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  const before = (await target.observe({})).position;

  await write(osc("state=working"));
  const boundary = target.position();

  await write(
    Array.from({ length: 300 }, (_, index) => osc(`state=working:progress=${index % 101}`)).join(
      "",
    ),
  );

  expect(await wait(target, ["working"], before)).toMatchObject({
    reason: "matched",
    record: { appearanceSeq: boundary.seq },
  });

  for (let index = 1; index < 256; index++) {
    await write(osc(`state=${index % 2 ? "done" : "working"}`));
  }

  expect((await wait(target, ["working"], before)).reason).toBe("matched");

  await write(osc("state=error"));

  expect(await wait(target, ["error"], before)).toMatchObject({
    reason: "matched",
    record: { state: "error", appearanceSeq: target.position().seq },
  });

  expect(await wait(target, ["blocked"], before)).toMatchObject({
    reason: "gap",
    retainedAfter: boundary,
  });

  expect((await wait(target, ["blocked"], boundary, 1)).reason).toBe("timeout");

  expect(await wait(target, ["error"], boundary)).toMatchObject({
    reason: "matched",
    record: { state: "error" },
  });

  expect(target.programStatus.snapshot()).toHaveLength(1);
});

test("a retained match wins after partial batch eviction; absent matches report the gap", async () => {
  const { model: target, write } = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  const before = (await target.observe({})).position;

  await write(
    Array.from({ length: 257 }, (_, index) => osc(`state=${index % 2 ? "done" : "working"}`)).join(
      "",
    ),
  );

  const after = (await target.observe({})).position;

  const done = await wait(target, ["done"], before);

  expectAppearance(done, { state: "done", after: before });
  expect(done.snapshot.position).toEqual(after);

  const gap = await wait(target, ["error"], before);

  expect(gap.reason).toBe("gap");
  if (gap.reason === "gap") {
    expect(gap.retainedAfter.epoch).toBe(after.epoch);
    expect(gap.retainedAfter.seq).toBeGreaterThan(before.seq);
    expect(gap.retainedAfter.seq).toBeLessThanOrEqual(after.seq);
  }

  expect((await wait(target, ["done"], after, 1)).reason).toBe("timeout");
});

test("a live segment matches after checking more than 256 appearances across batches", async () => {
  const { model: target, write } = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  const before = (await target.observe({})).position;
  const pending = wait(target, ["error"], before);

  for (let batch = 0; batch < 3; batch++) {
    await write(
      Array.from({ length: 100 }, (_, index) =>
        osc(`state=${index % 2 ? "done" : "working"}`),
      ).join(""),
    );
  }

  await write(osc("state=error"));
  expect(await pending).toMatchObject({ reason: "matched", record: { state: "error" } });
});

test.each([true, false])(
  "a live segment prefers a retained match after oversized output (explicit after: %s)",
  async (explicitAfter) => {
    const { model: target, write } = await startObservation({
      cols: 80,
      rows: 3,
      historyLines: 10,
    });

    const before = (await target.observe({})).position;
    const pending = wait(target, ["error"], explicitAfter ? before : undefined);

    await write(
      Array.from({ length: 257 }, (_, index) =>
        osc(`state=${index % 2 ? "done" : "working"}`),
      ).join("") + osc("state=error"),
    );

    expect(await pending).toMatchObject({
      reason: "matched",
      record: { state: "error", appearanceSeq: target.position().seq },
    });
  },
);

test.each(["two matches", "oversized history"])(
  "CLI no-after continuation uses retained history after %s between segments",
  async (scenario) => {
    const { model: target, write } = await startObservation({
      cols: 80,
      rows: 3,
      historyLines: 10,
    });

    const calls: { after: TerminalPosition | undefined; timeoutMs: number }[] = [];

    const before = target.position();

    const reports =
      (scenario === "oversized history"
        ? Array.from({ length: 257 }, (_, index) =>
            osc(`state=${index % 2 ? "done" : "working"}`),
          ).join("")
        : "") +
      osc("state=blocked") +
      osc("state=done") +
      osc("state=clear");

    const result = await waitForProgramState(
      async (after, timeoutMs) => {
        calls.push({ after, timeoutMs });

        const reply = await target.wait(
          parseScreenWait({ mode: "state", states: ["blocked", "done"], after }),
          Date.now() + timeoutMs,
        );

        if (calls.length === 1) {
          expect(reply).toMatchObject({ reason: "timeout", snapshot: { position: before } });
          // Output arrives after the atomic timeout snapshot, before its reply reaches the CLI.
          await write(reports);
        }

        return reply;
      },
      undefined,
      { entry: "remote", timeoutMs: maxTerminalTimeoutMs + 1000 },
    );

    expectAppearance(result, { state: "done", after: before });
    expect(result.snapshot).toMatchObject({ position: target.position(), programStatus: [] });

    expect(calls).toHaveLength(2);
    expect(calls[0]!.after).toBeUndefined();
    expect(calls[0]!.timeoutMs).toBeGreaterThan(0);
    expect(calls[0]!.timeoutMs).toBeLessThanOrEqual(maxTerminalTimeoutMs);
    expect(calls[1]!.after).toMatchObject(before);
    expect(calls[1]!.timeoutMs).toBeGreaterThan(0);
    expect(calls[1]!.timeoutMs).toBeLessThanOrEqual(1000);
  },
  15000,
);

test("a timeout snapshot excludes a batch queued behind its history check", async () => {
  const { model: target, write } = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  const before = (await target.observe({})).position;

  const pending = target.wait({ mode: "state", states: ["error"], after: before }, Date.now() - 1);

  await write(Buffer.from(osc("state=error") + osc("state=clear")));
  const timeout = await pending;

  expect(timeout).toMatchObject({ reason: "timeout", snapshot: { position: before } });

  const after = timeout.snapshot.position;
  const matched = await wait(target, ["error"], after);

  expectAppearance(matched, { state: "error", after });
});

test("timeout includes checked output and another epoch returns reset", async () => {
  const { model: target, write } = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  const initial = (await target.observe({})).position;

  await write(osc("state=working"));
  const timeout = await wait(target, ["error"], initial, 1);

  expect(timeout).toMatchObject({ reason: "timeout", snapshot: { position: target.position() } });
  await write(osc("state=error") + osc("state=clear"));

  const after = timeout.snapshot.position;
  const matched = await wait(target, ["error"], after);

  expectAppearance(matched, { state: "error", after });

  expect((await wait(target, ["error"], { epoch: "old", seq: 0 })).reason).toBe("reset");
});
