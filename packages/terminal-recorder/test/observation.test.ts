import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { defaultTerminalHistoryLines, limits } from "@kiteline/shared/protocol";
import { expect, test } from "vitest";
import { startObservation } from "./support/observation.js";

test("snapshots preserve queue order, pending wrap and partially parsed control sequences", async () => {
  const { model: terminal, write, resizePane } = await startObservation();

  const before = terminal.position();

  await write(Buffer.from("1234567890"));
  const pendingWrap = terminal.position();

  expect(pendingWrap.seq).toBeGreaterThan(before.seq);
  const first = terminal.observe({});

  await resizePane(12, 4);
  const resized = terminal.position();

  expect(resized.seq).toBeGreaterThan(pendingWrap.seq);
  await write(Buffer.from("\r\n界🙂é\x1b[3"));
  const second = terminal.observe({});

  expect(terminal.position().seq).toBeGreaterThan(resized.seq);

  expect(await first).toMatchObject({
    cols: 10,
    rows: 3,
    cursor: { x: 10, y: 0, visible: true },
    screen: [{ text: "1234567890", wrapped: false }, {}, {}],
    position: pendingWrap,
  });

  expect(await second).toMatchObject({
    cols: 12,
    rows: 4,
    position: terminal.position(),
    screen: [{}, { text: "界🙂é", wrapped: false }, {}, {}],
  });

  await write(Buffer.from("1mX"));

  expect(await terminal.observe({ attrs: true })).toMatchObject({
    screen: [{}, { text: "界🙂éX", attrs: [{ start: 5, end: 6, fg: { palette: 1 } }] }, {}, {}],
  });
});

test("pane activity reflects actual key writes and output, including in the final capture", async (): Promise<void> => {
  const { model, sendKey, write, resizePane } = await startObservation({ output: "literal" });

  expect(await model.activity()).toEqual({});
  const beforeKey: number = Date.now();

  await sendKey();

  const { lastInputAt, lastOutputAt } = await model.activity();

  expect(lastInputAt).toBeGreaterThanOrEqual(beforeKey);
  expect(lastInputAt).toBeLessThanOrEqual(Date.now());
  expect(lastOutputAt).toBeUndefined();

  const beforeOutput: number = Date.now();

  await write("result");
  const output = await model.activity();

  expect(output.lastInputAt).toBe(lastInputAt);
  expect(output.lastOutputAt).toBeGreaterThanOrEqual(beforeOutput);
  expect(output.lastOutputAt).toBeLessThanOrEqual(Date.now());

  await resizePane(20, 6);
  expect(await model.endResult({ exitCode: 0, explicit: false })).toMatchObject(output);
});

test("snapshots always include the screen and current input at an option-independent position", async () => {
  const { model: terminal, sendKey, write } = await startObservation({ output: "literal" });

  const initial = await terminal.observe({});

  expect(initial).toMatchObject({
    reason: "full",
    input: { epoch: initial.position.epoch, inputSeq: 0 },
  });

  expect(initial.position).toEqual({ epoch: initial.position.epoch, seq: 0 });
  await sendKey();

  expect(await terminal.observe({})).toMatchObject({
    reason: "full",
    position: initial.position,
    input: { epoch: initial.position.epoch, inputSeq: 1 },
    screen: [{ text: "", wrapped: false }, {}, {}],
  });

  const withTail = await terminal.observe({ tail: 0 });

  expect(withTail).toMatchObject({
    reason: "full",
    tail: { lines: [] },
  });

  expect(withTail.position).toEqual(initial.position);
  const withAttrs = await terminal.observe({ attrs: true });

  expect(withAttrs).toMatchObject({
    reason: "full",
    screen: [{ attrs: [] }, { attrs: [] }, { attrs: [] }],
  });

  expect(withAttrs.position).toEqual(initial.position);
  await write(Buffer.from("\x1b[H"));
  expect(terminal.position().seq).toBeGreaterThan(initial.position.seq);

  expect(await terminal.observe({})).toMatchObject({
    reason: "full",
    position: terminal.position(),
    screen: [{ text: "" }, {}, {}],
  });
});

test("attribute-only repaint changes position and reports named non-default cell spans", async () => {
  const { model: terminal, write } = await startObservation();

  await write(Buffer.from("界🙂é"));
  const first = await terminal.observe({ attrs: true });

  await write(Buffer.from("\r\x1b[7;1;38;2;1;2;3;48;5;4m界🙂\x1b[0mé"));
  const second = await terminal.observe({ attrs: true });

  expect(second.position.seq).toBeGreaterThan(first.position.seq);

  expect(second).toMatchObject({
    reason: "full",
    position: terminal.position(),
    screen: [
      {
        text: "界🙂é",
        attrs: [
          {
            start: 0,
            end: 4,
            inverse: true,
            bold: true,
            fg: { rgb: "#010203" },
            bg: { palette: 4 },
          },
        ],
      },
      { attrs: [] },
      { attrs: [] },
    ],
  });

  expect(first.screen.map((line) => line.text)).toEqual(second.screen.map((line) => line.text));
  expect(first.screen[0]?.attrs).toEqual([]);
});

test("physical wrapped rows and normal history remain available while alternate is active", async () => {
  const { model: terminal, write } = await startObservation({ cols: 4, rows: 2 });

  await write(Buffer.from("12345\r\nH\r\nN"));

  expect(await terminal.observe({ tail: 1 })).toMatchObject({
    active: "normal",
    screen: [
      { text: "H", wrapped: false },
      { text: "N", wrapped: false },
    ],
    tail: { buffer: "normal", omitted: 1, lines: [{ text: "5", wrapped: true }] },
  });

  await write(Buffer.from("\x1b[?1049h\x1b[H\x1b[2J\x1b[?25l\x1b[?2026hALT"));

  expect(await terminal.observe({ tail: 2 })).toMatchObject({
    active: "alternate",
    cursor: { x: 3, y: 0, visible: false },
    synchronizedOutput: true,
    screen: [{ text: "ALT" }, { text: "" }],
    tail: {
      buffer: "normal",
      omitted: 0,
      lines: [
        { text: "1234", wrapped: false },
        { text: "5", wrapped: true },
      ],
    },
  });

  await write(Buffer.from("\x1b[?1049l\x1b[?2026l"));

  expect(await terminal.observe({})).toMatchObject({
    active: "normal",
    synchronizedOutput: false,
    screen: [{ text: "H" }, { text: "N" }],
  });
});

test("change sees earlier output and epoch resets; input alone times out with the full screen", async () => {
  const { model: terminal, write, sendKey } = await startObservation();

  const before = terminal.position();

  await write(Buffer.from("READY"));

  expect(await terminal.wait({ mode: "change", after: before }, Date.now() + 200)).toMatchObject({
    reason: "changed",
    snapshot: { screen: [{ text: "READY" }, {}, {}] },
  });

  expect(
    await terminal.wait(
      { mode: "change", after: { epoch: "previous", seq: 99 } },
      Date.now() + 200,
    ),
  ).toMatchObject({ reason: "reset", snapshot: { screen: [{ text: "READY" }, {}, {}] } });

  const current = terminal.position();
  const waiting = terminal.wait({ mode: "change", after: current }, Date.now() + 30);

  await sendKey();

  expect(await waiting).toMatchObject({
    reason: "timeout",
    snapshot: { position: current, input: { inputSeq: 1 }, screen: [{ text: "READY" }, {}, {}] },
  });
});

test("quiet counts identical repaint activity and a shorter deadline returns the full screen", async () => {
  const { model: terminal, write } = await startObservation();

  const after = terminal.position();
  const startedAt: number = Date.now();

  await write("SAME");
  const deadline = Date.now() + 500;
  const result = terminal.wait({ mode: "attention", after, quietMs: 250 }, deadline);

  while (Date.now() < deadline) {
    await write("\x1b[H");
    await delay(20);
  }

  expect(await result).toMatchObject({
    reason: "timeout",
    snapshot: { screen: [{ text: "SAME" }, {}, {}] },
  });

  // A slow capture may already have consumed the original quiet interval.
  const nextWaitAt: number = Date.now();
  const timeSinceStart: number = nextWaitAt - startedAt;
  const quietMs: number = timeSinceStart + 40;

  expect(await terminal.wait({ mode: "attention", after, quietMs }, nextWaitAt + 10)).toMatchObject(
    {
      reason: "timeout",
      snapshot: { screen: [{ text: "SAME" }, {}, {}] },
    },
  );

  expect(
    await terminal.wait({ mode: "attention", after, quietMs: 20 }, Date.now() + 200),
  ).toMatchObject({
    reason: "quiet",
    snapshot: { screen: [{ text: "SAME" }, {}, {}] },
  });
});

test.each([
  {
    name: "quiet times out when the deadline precedes quiet and the timer runs late",
    quietMs: 80,
    timeoutMs: 20,
    expectedReason: "timeout",
  },
  {
    name: "quiet succeeds when quiet precedes the deadline and the timer runs late",
    quietMs: 20,
    timeoutMs: 80,
    expectedReason: "quiet",
  },
])("$name", async ({ quietMs, timeoutMs, expectedReason }) => {
  const { model: terminal, write } = await startObservation();
  const callbackDelayMs = 120;

  const after = terminal.position();

  await write(Buffer.from("READY"));
  const waiting = terminal.wait({ mode: "attention", after, quietMs }, Date.now() + timeoutMs);

  Atomics.wait(
    new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
    0,
    0,
    callbackDelayMs,
  );

  expect(await waiting).toMatchObject({
    reason: expectedReason,
    snapshot: { screen: [{ text: "READY" }, {}, {}] },
  });
});

test("dispose rejects an outstanding wait and subsequent observations", async () => {
  const { model: terminal } = await startObservation();

  const waiting = terminal.wait({ mode: "change", after: terminal.position() }, Date.now() + 1000);

  const rejection = expect(waiting).rejects.toMatchObject({ code: "recording_unavailable" });

  await terminal.dispose();
  await rejection;

  await expect(terminal.observe({})).rejects.toMatchObject({
    code: "recording_unavailable",
  });
});

test("an oversized styled history rejects the snapshot and leaves recording usable", async () => {
  const { model: terminal, write, sendKey } = await startObservation({ cols: 500, rows: 2 });

  const line = "\x1b[31mx\x1b[32my".repeat(250);

  await write(Buffer.from((line + "\r\n").repeat(60) + "\x1b[0m"));

  await expect(terminal.observe({ attrs: true, tail: 100 })).rejects.toMatchObject({
    code: "limit_exceeded",
  });

  const before = terminal.position();

  await sendKey();
  await write(Buffer.from("STILL_ALIVE"));
  expect(terminal.position().seq).toBeGreaterThan(before.seq);
  expect(terminal.position().epoch).toBe(before.epoch);

  expect(await terminal.observe({})).toMatchObject({
    reason: "full",
    position: terminal.position(),
    input: { inputSeq: 1 },
    screen: [{}, { text: "STILL_ALIVE" }],
  });
});

test(
  "dense true colours retain the default history and bound longer restores to whole rows",
  // Two large writes through ConPTY and two captures share this test budget.
  { timeout: process.platform === "win32" ? 120_000 : 60_000 },
  async (): Promise<void> => {
    const rows: number = 40;
    const colouredColumns: number = 200;
    const historyLines: number = defaultTerminalHistoryLines;

    const { model, write } = await startObservation({
      cols: colouredColumns + 1,
      rows,
      historyLines: historyLines * 2,
    });

    const colours: string = Array.from(
      { length: colouredColumns },
      (_, column) => `\x1b[38;2;${column};101;102;48;2;200;${255 - column};100mX`,
    ).join("");

    const line: string = colours + "\x1b[0m\r\n";

    await write("FIRST\r\n" + line.repeat(historyLines + rows - 2) + "MIDDLE");

    const first = new AbortController();

    await model.attach(
      "retained",
      (snapshot) => {
        expect(snapshot.historySize).toBe(historyLines);
        expect(snapshot.historyLimited).toBe(false);
        expect(snapshot.encoding).toBe("gzip");
        expect(snapshot.data.length).toBeLessThanOrEqual(limits.terminalSnapshotBytes);
        const replay = gunzipSync(snapshot.data);

        expect(replay.length).toBeGreaterThan(limits.terminalSnapshotBytes);
        expect(replay.includes("FIRST")).toBe(true);
        expect(replay.includes("MIDDLE")).toBe(true);
      },
      () => {},
      first.signal,
    );

    first.abort();
    await write("\r\n" + line.repeat(historyLines - 1) + "LAST");

    const second = new AbortController();

    await model.attach(
      "retained",
      (snapshot) => {
        expect(snapshot.historySize).toBe(historyLines * 2);
        expect(snapshot.historyLimited).toBe(true);
        const replay = gunzipSync(snapshot.data);

        expect(replay.length).toBeLessThanOrEqual(limits.terminalReplayBytes);
        expect(replay.includes("FIRST")).toBe(false);
        expect(replay.includes("MIDDLE")).toBe(true);
        expect(replay.includes("LAST")).toBe(true);
        const firstLine = replay.subarray(0, replay.indexOf("\r\n")).toString();

        expect(firstLine.match(/X/g)).toHaveLength(colouredColumns);
      },
      () => {},
      second.signal,
    );

    second.abort();
  },
);
