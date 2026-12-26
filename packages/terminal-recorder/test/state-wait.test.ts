import { expect, test } from "vitest";
import {
  parseScreenWait,
  maxTerminalTimeoutMs,
  type ProgramState,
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

test("history returns the latest matching appearance in a batch even after clear", async () => {
  const target = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  try {
    const before = (await target.observe({})).position;

    await target.write(osc("state=done") + osc("state=error") + osc("state=clear"));
    const result = await wait(target, ["error", "done"], before);

    expect(result).toMatchObject({
      reason: "matched",
      record: { id: "", state: "error", appearanceSeq: before.seq + 1 },
      snapshot: { position: { seq: before.seq + 1 }, programStatus: [] },
    });

    const done = await wait(target, ["done"], before);

    expect(done).toMatchObject({
      reason: "matched",
      record: { state: "done", appearanceSeq: before.seq + 1 },
    });

    const after = (await target.observe({})).position;

    expect((await wait(target, ["done", "error"], after, 1)).reason).toBe("timeout");
  } finally {
    await target.dispose();
  }
});

test("no-after checks current records then returns the latest new transient match", async () => {
  const target = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  try {
    await target.write(osc("state=done"));

    expect(await wait(target, ["error", "done"])).toMatchObject({
      reason: "matched",
      record: { state: "done", appearanceSeq: 1 },
    });

    await target.write(osc("state=clear"));
    const pending = wait(target, ["done", "error"]);

    await target.write(osc("state=done") + osc("state=error") + osc("state=clear"));

    expect(await pending).toMatchObject({
      reason: "matched",
      record: { state: "error", appearanceSeq: 3 },
      snapshot: { programStatus: [] },
    });

    expect((await wait(target, ["done"], undefined, 1)).reason).toBe("timeout");
  } finally {
    await target.dispose();
  }
});

test("a matched snapshot resumes after the last blocked/done appearance in its batch", async () => {
  const target = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  try {
    const before = target.position();
    const reports = osc("state=blocked") + osc("state=done") + osc("state=clear");

    await target.write(reports);
    const first = await wait(target, ["blocked", "done"], before);

    expect(first).toMatchObject({
      reason: "matched",
      record: { state: "done", appearanceSeq: before.seq + 1 },
      snapshot: { position: { seq: before.seq + 1 }, programStatus: [] },
    });

    const pending = wait(target, ["blocked", "done"], first.snapshot.position);

    await target.write(reports);

    expect(await pending).toMatchObject({
      reason: "matched",
      record: { state: "done", appearanceSeq: first.snapshot.position.seq + 1 },
      snapshot: { position: { seq: first.snapshot.position.seq + 1 }, programStatus: [] },
    });
  } finally {
    await target.dispose();
  }
});

test("history chooses the latest match across output batches", async () => {
  const target = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  try {
    const before = target.position();

    await target.write(osc("state=error"));
    await target.write(osc("state=done") + osc("state=clear"));

    expect(await wait(target, ["done", "error"], before)).toMatchObject({
      reason: "matched",
      record: { state: "done", appearanceSeq: before.seq + 2 },
    });
  } finally {
    await target.dispose();
  }
});

test("state waits only match root records while snapshots retain child reports", async () => {
  const target = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  try {
    const before = (await target.observe({})).position;

    await target.write(osc("state=blocked:id=child/grand") + osc("state=blocked:id=child"));
    expect((await wait(target, ["blocked"], before, 1)).reason).toBe("timeout");
    expect((await wait(target, ["blocked"], undefined, 1)).reason).toBe("timeout");
    await target.write(osc("state=blocked"));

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
  } finally {
    await target.dispose();
  }
});

test("a retained state match takes precedence over an expired deadline", async () => {
  const target = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  try {
    const before = target.position();

    await target.write(Buffer.from(osc("state=done")));

    expect(
      await target.wait({ mode: "state", states: ["done"], after: before }, Date.now() - 1),
    ).toMatchObject({
      reason: "matched",
      record: { state: "done", appearanceSeq: before.seq + 1 },
    });
  } finally {
    await target.dispose();
  }
});

test("repeated reports keep the current record's original appearance position", async () => {
  const target = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  try {
    await target.write(osc("state=done"));
    const appearedAt = target.position();

    await target.write("later output");
    await target.write(osc("state=done"));

    expect(await wait(target, ["done"])).toMatchObject({
      reason: "matched",
      record: { state: "done", appearanceSeq: appearedAt.seq },
      snapshot: { position: { seq: appearedAt.seq + 2 } },
    });
  } finally {
    await target.dispose();
  }
});

test.each(["clear", "prompt", "RIS"])(
  "%s clears current records without deleting same-epoch history",
  async (clear) => {
    const target = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

    try {
      const before = (await target.observe({})).position;

      await target.write(osc("state=blocked"));

      let clearSequence: string;

      if (clear === "clear") {
        clearSequence = osc("state=clear");
      } else if (clear === "prompt") {
        clearSequence = "\x1b]133;A\x07";
      } else {
        clearSequence = "\x1bc";
      }

      await target.write(clearSequence);

      expect(await wait(target, ["blocked"], before)).toMatchObject({
        reason: "matched",
        record: { state: "blocked", appearanceSeq: 1 },
        snapshot: { programStatus: [] },
      });
    } finally {
      await target.dispose();
    }
  },
);

test("256 appearances are retained independently of current-record count and repetitions", async () => {
  const target = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  try {
    const before = (await target.observe({})).position;

    await target.write(osc("state=working"));

    await target.write(
      Array.from({ length: 300 }, (_, index) => osc(`state=working:progress=${index % 101}`)).join(
        "",
      ),
    );

    expect(await wait(target, ["working"], before)).toMatchObject({
      reason: "matched",
      record: { appearanceSeq: 1 },
    });

    for (let index = 1; index < 256; index++) {
      await target.write(osc(`state=${index % 2 ? "done" : "working"}`));
    }

    expect((await wait(target, ["working"], before)).reason).toBe("matched");
    const boundary = { epoch: before.epoch, seq: 1 };

    await target.write(osc("state=error"));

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
  } finally {
    await target.dispose();
  }
});

test("a retained match wins after partial batch eviction; absent matches report the gap", async () => {
  const target = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  try {
    const before = (await target.observe({})).position;

    await target.write(
      Array.from({ length: 257 }, (_, index) =>
        osc(`state=${index % 2 ? "done" : "working"}`),
      ).join(""),
    );

    const after = (await target.observe({})).position;

    expect(await wait(target, ["done"], before)).toMatchObject({
      reason: "matched",
      record: { state: "done", appearanceSeq: after.seq },
    });

    const gap = await wait(target, ["error"], before);

    expect(gap.reason).toBe("gap");
    if (gap.reason === "gap") {
      expect(gap.retainedAfter.epoch).toBe(after.epoch);
      expect(gap.retainedAfter.seq).toBeGreaterThan(before.seq);
      expect(gap.retainedAfter.seq).toBeLessThanOrEqual(after.seq);
    }

    expect((await wait(target, ["done"], after, 1)).reason).toBe("timeout");
  } finally {
    await target.dispose();
  }
});

test("a live segment matches after checking more than 256 appearances across batches", async () => {
  const target = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  try {
    const before = (await target.observe({})).position;
    const pending = wait(target, ["error"], before);

    for (let batch = 0; batch < 3; batch++) {
      await target.write(
        Array.from({ length: 100 }, (_, index) =>
          osc(`state=${index % 2 ? "done" : "working"}`),
        ).join(""),
      );
    }

    await target.write(osc("state=error"));
    expect(await pending).toMatchObject({ reason: "matched", record: { state: "error" } });
  } finally {
    await target.dispose();
  }
});

test.each([true, false])(
  "a live segment prefers a retained match after oversized output (explicit after: %s)",
  async (explicitAfter) => {
    const target = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

    try {
      const before = (await target.observe({})).position;
      const pending = wait(target, ["error"], explicitAfter ? before : undefined);

      await target.write(
        Array.from({ length: 257 }, (_, index) =>
          osc(`state=${index % 2 ? "done" : "working"}`),
        ).join("") + osc("state=error"),
      );

      expect(await pending).toMatchObject({
        reason: "matched",
        record: { state: "error", appearanceSeq: target.position().seq },
      });
    } finally {
      await target.dispose();
    }
  },
);

test.each(["two matches", "oversized history"])(
  "CLI no-after continuation uses retained history after %s between segments",
  async (scenario) => {
    const target = await startObservation({ cols: 80, rows: 3, historyLines: 10 });
    const calls: { after: TerminalPosition | undefined; timeoutMs: number }[] = [];

    try {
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
            await target.write(reports);
          }

          return reply;
        },
        undefined,
        { entry: "remote", timeoutMs: maxTerminalTimeoutMs + 1000 },
      );

      expect(result).toMatchObject({
        reason: "matched",
        record: { state: "done", appearanceSeq: target.position().seq },
        snapshot: { position: { seq: target.position().seq }, programStatus: [] },
      });

      expect(calls).toHaveLength(2);
      expect(calls[0]!.after).toBeUndefined();
      expect(calls[0]!.timeoutMs).toBeGreaterThan(0);
      expect(calls[0]!.timeoutMs).toBeLessThanOrEqual(maxTerminalTimeoutMs);
      expect(calls[1]!.after).toMatchObject(before);
      expect(calls[1]!.timeoutMs).toBeGreaterThan(0);
      expect(calls[1]!.timeoutMs).toBeLessThanOrEqual(1000);
    } finally {
      await target.dispose();
    }
  },
  15000,
);

test("a timeout snapshot excludes a batch queued behind its history check", async () => {
  const target = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  try {
    const before = (await target.observe({})).position;

    const pending = target.wait(
      { mode: "state", states: ["error"], after: before },
      Date.now() - 1,
    );

    await target.write(Buffer.from(osc("state=error") + osc("state=clear")));
    const timeout = await pending;

    expect(timeout).toMatchObject({ reason: "timeout", snapshot: { position: before } });

    expect(await wait(target, ["error"], timeout.snapshot.position)).toMatchObject({
      reason: "matched",
      record: { state: "error", appearanceSeq: before.seq + 1 },
    });
  } finally {
    await target.dispose();
  }
});

test("timeout includes checked output and another epoch returns reset", async () => {
  const target = await startObservation({ cols: 80, rows: 3, historyLines: 10 });

  try {
    const initial = (await target.observe({})).position;
    const pending = wait(target, ["error"], initial, 20);

    await target.write(osc("state=working"));
    const timeout = await pending;

    expect(timeout).toMatchObject({ reason: "timeout", snapshot: { position: { seq: 1 } } });
    await target.write(osc("state=error") + osc("state=clear"));

    expect(await wait(target, ["error"], timeout.snapshot.position)).toMatchObject({
      reason: "matched",
      record: { appearanceSeq: 2 },
    });

    expect((await wait(target, ["error"], { epoch: "old", seq: 0 })).reason).toBe("reset");
  } finally {
    await target.dispose();
  }
});
