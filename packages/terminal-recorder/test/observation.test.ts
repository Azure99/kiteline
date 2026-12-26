import { expect, test } from "vitest";
import { startObservation } from "./support/observation.js";

test("snapshots preserve queue order, pending wrap and partially parsed control sequences", async () => {
  const terminal = await startObservation();

  try {
    await terminal.write(Buffer.from("1234567890"));
    const first = terminal.observe({});

    await terminal.resizePane(12, 4);
    await terminal.write(Buffer.from("\r\n界🙂é\x1b[3"));
    const second = terminal.observe({});

    expect(await first).toMatchObject({
      cols: 10,
      rows: 3,
      cursor: { x: 10, y: 0, visible: true },
      screen: [{ text: "1234567890", wrapped: false }, {}, {}],
      position: { seq: 1 },
    });

    expect(await second).toMatchObject({
      cols: 12,
      rows: 4,
      position: { seq: 3 },
      screen: [{}, { text: "界🙂é", wrapped: false }, {}, {}],
    });

    await terminal.write(Buffer.from("1mX"));

    expect(await terminal.observe({ attrs: true })).toMatchObject({
      screen: [{}, { text: "界🙂éX", attrs: [{ start: 5, end: 6, fg: { palette: 1 } }] }, {}, {}],
    });
  } finally {
    await terminal.dispose();
  }
});

test("snapshots always include the screen and current input at an option-independent position", async () => {
  const terminal = await startObservation();

  try {
    const initial = await terminal.observe({});

    expect(initial).toMatchObject({
      reason: "full",
      input: { epoch: initial.position.epoch, inputSeq: 0 },
    });

    expect(initial.position).toEqual({ epoch: initial.position.epoch, seq: 0 });
    await terminal.sendKey();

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
    await terminal.write(Buffer.from("\x1b[H"));

    expect(await terminal.observe({})).toMatchObject({
      reason: "full",
      position: { seq: 1 },
      screen: [{ text: "" }, {}, {}],
    });
  } finally {
    await terminal.dispose();
  }
});

test("attribute-only repaint changes position and reports named non-default cell spans", async () => {
  const terminal = await startObservation();

  try {
    await terminal.write(Buffer.from("界🙂é"));
    const first = await terminal.observe({ attrs: true });

    await terminal.write(Buffer.from("\r\x1b[7;1;38;2;1;2;3;48;5;4m界🙂\x1b[0mé"));
    const second = await terminal.observe({ attrs: true });

    expect(second).toMatchObject({
      reason: "full",
      position: { seq: first.position.seq + 1 },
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
  } finally {
    await terminal.dispose();
  }
});

test("physical wrapped rows and normal history remain available while alternate is active", async () => {
  const terminal = await startObservation({ cols: 4, rows: 2 });

  try {
    await terminal.write(Buffer.from("12345\r\nH\r\nN"));

    expect(await terminal.observe({ tail: 1 })).toMatchObject({
      active: "normal",
      screen: [
        { text: "H", wrapped: false },
        { text: "N", wrapped: false },
      ],
      tail: { buffer: "normal", omitted: 1, lines: [{ text: "5", wrapped: true }] },
    });

    await terminal.write(Buffer.from("\x1b[?1049h\x1b[H\x1b[2J\x1b[?25l\x1b[?2026hALT"));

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

    await terminal.write(Buffer.from("\x1b[?1049l\x1b[?2026l"));

    expect(await terminal.observe({})).toMatchObject({
      active: "normal",
      synchronizedOutput: false,
      screen: [{ text: "H" }, { text: "N" }],
    });
  } finally {
    await terminal.dispose();
  }
});

test("change sees earlier output and epoch resets; input alone times out with the full screen", async () => {
  const terminal = await startObservation();

  try {
    const before = terminal.position();

    await terminal.write(Buffer.from("READY"));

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

    await terminal.sendKey();

    expect(await waiting).toMatchObject({
      reason: "timeout",
      snapshot: { position: current, input: { inputSeq: 1 }, screen: [{ text: "READY" }, {}, {}] },
    });
  } finally {
    await terminal.dispose();
  }
});

test("quiet counts identical repaint activity and a shorter deadline returns the full screen", async () => {
  const terminal = await startObservation();
  let timer: NodeJS.Timeout | undefined;

  try {
    await terminal.write(Buffer.from("SAME"));
    timer = setInterval(() => terminal.output(Buffer.from("\x1b[H")), 5);

    expect(await terminal.wait({ mode: "quiet", quietMs: 40 }, Date.now() + 100)).toMatchObject({
      reason: "timeout",
      snapshot: { screen: [{ text: "SAME" }, {}, {}] },
    });

    clearInterval(timer);

    expect(await terminal.wait({ mode: "quiet", quietMs: 40 }, Date.now() + 10)).toMatchObject({
      reason: "timeout",
      snapshot: { screen: [{ text: "SAME" }, {}, {}] },
    });

    expect(await terminal.wait({ mode: "quiet", quietMs: 20 }, Date.now() + 200)).toMatchObject({
      reason: "quiet",
      snapshot: { screen: [{ text: "SAME" }, {}, {}] },
    });
  } finally {
    clearInterval(timer);
    await terminal.dispose();
  }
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
  const terminal = await startObservation();
  const callbackDelayMs = 120;

  try {
    await terminal.write(Buffer.from("READY"));
    const waiting = terminal.wait({ mode: "quiet", quietMs }, Date.now() + timeoutMs);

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
  } finally {
    await terminal.dispose();
  }
});

test("dispose rejects an outstanding wait and subsequent observations", async () => {
  const terminal = await startObservation();

  const waiting = terminal.wait({ mode: "change", after: terminal.position() }, Date.now() + 1000);

  const rejection = expect(waiting).rejects.toMatchObject({ code: "recording_unavailable" });

  await terminal.dispose();
  await rejection;

  await expect(terminal.observe({})).rejects.toMatchObject({
    code: "recording_unavailable",
  });
});

test("an oversized styled history rejects the snapshot and leaves recording usable", async () => {
  const terminal = await startObservation({ cols: 512, rows: 2 });

  try {
    const line = "\x1b[31mx\x1b[32my".repeat(256);

    await terminal.write(Buffer.from((line + "\r\n").repeat(60) + "\x1b[0m"));

    await expect(terminal.observe({ attrs: true, tail: 100 })).rejects.toMatchObject({
      code: "limit_exceeded",
    });

    const before = terminal.position();

    await terminal.sendKey();
    await terminal.write(Buffer.from("STILL_ALIVE"));

    expect(await terminal.observe({})).toMatchObject({
      reason: "full",
      position: { epoch: before.epoch, seq: before.seq + 1 },
      input: { inputSeq: 1 },
      screen: [{}, { text: "STILL_ALIVE" }],
    });
  } finally {
    await terminal.dispose();
  }
});
