import { assert, expect, test } from "vitest";
import headless from "@xterm/headless";
import { limits, type ScreenLine } from "@kiteline/shared/protocol";
import type { TerminalEvent, TerminalFrame } from "@kiteline/shared/protocol/ipc";
import { terminalOutputCost } from "@kiteline/shared/protocol/ipc";
import {
  adaptTerminalProfile,
  terminalOptions,
  initializeTerminalUnicode,
} from "@kiteline/shared/terminal";
import type { Snapshot } from "../src/capture.js";
import { startObservation } from "./support/observation.js";
import { Attachment, terminalOutstandingBytes } from "../src/attachment.js";

function screen(cols = 80, rows = 24, history = 100, adapt = true) {
  const terminal = new headless.Terminal({ ...terminalOptions(history), cols, rows });

  initializeTerminalUnicode(terminal);

  if (adapt) {
    adaptTerminalProfile(terminal);
  }

  return {
    terminal,
    text: () => visibleGrid(terminal),
    write: (data: string | Uint8Array) =>
      new Promise<void>((resolve) => terminal.write(data, resolve)),
  };
}

async function apply(target: ReturnType<typeof screen>, event: TerminalEvent) {
  if (event.type === "output") {
    await target.write(event.data);
  } else {
    target.terminal.resize(event.cols, event.rows);
  }
}

function outputCredit(pieces: (Buffer | TerminalFrame)[]) {
  return pieces.reduce(
    (total, piece) =>
      total +
      terminalOutputCost(
        Buffer.isBuffer(piece) ? piece.length : Buffer.byteLength(JSON.stringify(piece)),
      ),
    0,
  );
}

function visibleGrid(terminal: InstanceType<typeof headless.Terminal>) {
  const buffer = terminal.buffer.active;

  return Array.from({ length: terminal.rows }, (_, y) => {
    const line = buffer.getLine(buffer.baseY + y)!;

    return {
      text: line.translateToString(false, 0, terminal.cols),
      wrapped: line.isWrapped,
    };
  });
}

test("resized observations exclude hidden old cells while retaining visible spaces and styles", async () => {
  const { model, write, resizePane } = await startObservation({ cols: 40, rows: 4 });

  await write(
    Buffer.from(
      "\x1b[?1049h" +
        Array.from(
          { length: 4 },
          (_, y) => `\x1b[${y + 1};1H${"original".padEnd(20, ".")}OLD_TAIL_${y}`,
        ).join(""),
    ),
  );

  await resizePane(12, 4);

  await write(
    Buffer.from(
      "\x1b[1;1H\x1b[31m中文A  \x1b[0m\x1b[K" +
        "\x1b[2;1HROW2  \x1b[K\x1b[3;1Hthird\x1b[K\x1b[4;1Hlast\x1b[K",
    ),
  );

  const observed = await model.observe({ attrs: true });

  expect(observed.screen.map((line) => line.text)).toEqual(["中文A  ", "ROW2  ", "third", "last"]);

  expect(observed.screen[0]!.attrs).toEqual([{ start: 0, end: 7, fg: { palette: 1 } }]);

  expect(observed.screen.flatMap((line) => line.attrs ?? []).every((run) => run.end <= 12)).toBe(
    true,
  );
});

test("window titles stay out of text without hiding repeated output or OSC titles", async () => {
  const target = screen();
  const titles: string[] = [];

  target.terminal.onTitleChange((title) => titles.push(title));
  try {
    const output = "PROBE> ls\r\n\x1b]2;ls\x1b\\\x1bkls\x1b\\alpha.txt\r\n";

    await target.write(output.repeat(2));

    expect(
      Array.from({ length: 4 }, (_, row) =>
        target.terminal.buffer.active.getLine(row)?.translateToString(true),
      ),
    ).toEqual(["PROBE> ls", "alpha.txt", "PROBE> ls", "alpha.txt"]);

    expect(titles).toContain("ls");
  } finally {
    target.terminal.dispose();
  }
});

test("retained recovery consumes a window title split across UTF-8 and escape boundaries", async () => {
  const { model, write } = await startObservation({ output: "literal", cols: 80, rows: 24 });

  const restored = screen();
  let snapshot!: Snapshot;
  const live: TerminalEvent[] = [];

  try {
    await write(Buffer.from("BEFORE\r\n"));
    for (const byte of Buffer.from("\x1bk窗口标题")) {
      await write(Buffer.from([byte]));
    }

    await model.attach(
      "retained",
      (value) => (snapshot = value),
      (event) => live.push(event),
      new AbortController().signal,
    );

    for (const byte of Buffer.from("\x1b\\AFTER\r\n")) {
      await write(Buffer.from([byte]));
    }

    await restored.write(snapshot.data);
    for (const event of live) {
      await apply(restored, event);
    }

    const lines = restored.terminal.buffer.active;

    expect(lines.getLine(0)?.translateToString(true)).toBe("BEFORE");
    expect(lines.getLine(1)?.translateToString(true)).toBe("AFTER");
  } finally {
    restored.terminal.dispose();
  }
});

test("snapshots replay the latest window title to a new display", async () => {
  const { model, write } = await startObservation({ cols: 80, rows: 24 });

  const restore = async (history: "retained" | "screen") => {
    let snapshot!: Snapshot;

    const displayLifetime = new AbortController();

    await model.attach(
      history,
      (value) => (snapshot = value),
      () => {},
      displayLifetime.signal,
    );

    displayLifetime.abort();
    const restored = screen();
    const titles: string[] = [];

    restored.terminal.onTitleChange((title) => titles.push(title));
    await restored.write(snapshot.data);

    restored.terminal.dispose();

    return titles;
  };

  await write(Buffer.from("\x1b]2;Codex · 等待确认\x07prompt> "));
  expect(await restore("retained")).toEqual(["Codex · 等待确认"]);
  expect(await restore("screen")).toEqual(["Codex · 等待确认"]);
  // An incomplete control sequence must not delay the latest title.
  await write(Buffer.from("\x1b]2;Updated title\x07\x1b["));
  expect((await restore("retained")).at(-1)).toBe("Updated title");
  await write(Buffer.from("0m"));
  expect(await restore("retained")).toEqual(["Updated title"]);
  await write(Buffer.from("\x1b]2;\x07"));
  expect(await restore("retained")).toEqual([]);
});

test("recovery respects the ACK window before ready, live output, resize and end", () => {
  const sent: (Buffer | TerminalFrame)[] = [];
  let closed = false;

  const attachment: Attachment = new Attachment("window", {
    send: (piece) => {
      sent.push(piece);

      return true;
    },
    onClose: () => {
      closed = true;
    },
    requestRedraw: () => assert.fail("Unexpected redraw"),
  });

  const data = Buffer.alloc(terminalOutstandingBytes * 2 + 7, 65);
  const byteCount = () => outputCredit(sent);

  try {
    attachment.start(
      {
        data,
        cols: 80,
        rows: 24,
        historyLimited: false,
        historySize: 0,
        synchronizedOutput: false,
        inputSeq: 0,
        activity: {},
      },
      100,
    );

    expect(byteCount()).toBeLessThanOrEqual(terminalOutstandingBytes);
    expect(byteCount()).toBeGreaterThan(terminalOutstandingBytes - limits.dataChunkBytes);
    expect(sent.some((piece) => !Buffer.isBuffer(piece) && piece.type === "ready")).toBe(false);
    attachment.output({ type: "output", data: Buffer.from("LIVE") });
    attachment.output({ type: "resize", cols: 40, rows: 12 });
    attachment.end(0);
    for (let step = 0; step < 8 && !closed; step++) {
      attachment.acknowledge(byteCount());
    }

    expect(closed).toBe(true);

    expect(Buffer.concat(sent.filter(Buffer.isBuffer))).toEqual(
      Buffer.concat([data, Buffer.from("LIVE")]),
    );

    expect(
      sent
        .filter((piece): piece is TerminalFrame => !Buffer.isBuffer(piece))
        .map((piece) => piece.type),
    ).toEqual(["restore.begin", "ready", "resize", "ended"]);

    const ready = sent.findIndex((piece) => !Buffer.isBuffer(piece) && piece.type === "ready");

    expect(Buffer.concat(sent.slice(0, ready).filter(Buffer.isBuffer))).toEqual(data);
  } finally {
    attachment.close();
  }
}, 15000);

test("small output and resize frames share the consumption window without losing order", () => {
  const sent: (Buffer | TerminalFrame)[] = [];

  const attachment: Attachment = new Attachment("small", {
    send: (piece) => {
      sent.push(piece);

      return true;
    },
    onClose: () => {},
    requestRedraw: () => assert.fail("Unexpected redraw"),
  });

  attachment.start(
    {
      data: Buffer.alloc(0),
      cols: 80,
      rows: 24,
      historyLimited: false,
      historySize: 0,
      synchronizedOutput: false,
      inputSeq: 0,
      activity: {},
    },
    0,
  );

  attachment.acknowledge(outputCredit(sent));
  const startingCredit = outputCredit(sent);
  const initialFrames = sent.length;

  const events = Array.from(
    { length: 3000 },
    (_, i): TerminalEvent =>
      i % 2
        ? { type: "resize", cols: 80 + (i % 3), rows: 24 }
        : { type: "output", data: Buffer.from("x") },
  );

  try {
    for (const event of events) {
      attachment.output(event);
    }

    expect(outputCredit(sent) - startingCredit).toBe(terminalOutstandingBytes);
    while (sent.length < events.length + initialFrames) {
      const consumed = outputCredit(sent);

      attachment.acknowledge(consumed);
      expect(outputCredit(sent) - consumed).toBeLessThanOrEqual(terminalOutstandingBytes);
    }

    expect(
      sent.slice(initialFrames).map((piece) => (Buffer.isBuffer(piece) ? piece.toString() : piece)),
    ).toEqual(events.map((event) => (event.type === "output" ? event.data.toString() : event)));
  } finally {
    attachment.close();
  }
});

test.each([
  { history: 5, region: "", count: 3 },
  { history: 0, region: "", count: 1000000 },
  { history: 5, region: "", count: 1000000 },
  { history: 5, region: "\x1b[1;4r", count: 1000000, height: 4 },
  { history: 5, region: "\x1b[2;4r", count: 20, fallback: true },
  { history: 5, region: "\x1b[?1049h", count: 20, fallback: true },
])(
  "scrolling retains the finite screen and saved cursor: $history / $region",
  async ({ history, region, count, fallback = false, height = 6 }) => {
    const actual = screen(20, 6, history);
    const expected = screen(20, 6, history, !fallback);

    try {
      const prefix =
        "\x1b[31mone\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\x1b[0m" + region + "\x1b[2;2H\x1b7";

      await actual.write(prefix + `\x1b[${count}S` + "\x1b8END");
      const scrolls = fallback ? `\x1b[${count}S` : "\x1b[S".repeat(Math.min(count, height));

      await expected.write(prefix + scrolls + "\x1b8END");
      expect(actual.text()).toEqual(expected.text());
      expect(actual.terminal.buffer.active.cursorY).toBe(expected.terminal.buffer.active.cursorY);
    } finally {
      actual.terminal.dispose();
      expected.terminal.dispose();
    }
  },
);

test.each([
  { final: "T", region: "" },
  { final: "^", region: "\x1b[2;5r" },
  { final: "L", region: "\x1b[2;5r" },
  { final: "M", region: "\x1b[?1049h\x1b[2;5r" },
  { final: "S", region: "\x1b[?1049h" },
  { final: "S", region: "\x1b[2;5r" },
])("bounded $final delegates screen and cursor behavior in $region", async ({ final, region }) => {
  for (const count of ["", "0", "1", "20", "2000"]) {
    for (const row of [1, 3, 6]) {
      const actual = screen(20, 6, 15);
      const expected = screen(20, 6, 15, false);

      try {
        const prefix =
          "old history\r\n".repeat(20) +
          region +
          "\x1b[31mone\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\x1b[0m" +
          `\x1b[${row};2H\x1b7`;

        await actual.write(prefix + `\x1b[${count}`);
        await actual.write(final + "\x1b8END");
        await expected.write(prefix + `\x1b[${count}${final}` + "\x1b8END");
        expect(actual.text()).toEqual(expected.text());
        expect(actual.terminal.buffer.active.cursorX).toBe(expected.terminal.buffer.active.cursorX);
        expect(actual.terminal.buffer.active.cursorY).toBe(expected.terminal.buffer.active.cursorY);
        expect(actual.terminal.buffer.normal.baseY).toBe(expected.terminal.buffer.normal.baseY);
      } finally {
        actual.terminal.dispose();
        expected.terminal.dispose();
      }
    }
  }
});

test.each(["", "0", "1", "8", "9", "10", "2147483647"])(
  "REP bounds ASCII repetition at the right edge: %s",
  async (count) => {
    const actual = screen(10, 3, 20);
    const expected = screen(10, 3, 20, false);

    try {
      await actual.write(`a\x1b[${count}b`);
      await expected.write("a".repeat(1 + Math.min(Number(count) || 1, 9)));
      expect(actual.text()).toEqual(expected.text());
      expect(actual.terminal.buffer.active.cursorX).toBe(expected.terminal.buffer.active.cursorX);
      expect(actual.terminal.buffer.normal.baseY).toBe(0);
    } finally {
      actual.terminal.dispose();
      expected.terminal.dispose();
    }
  },
);

test.each(["", "0", "2147483647"])("REP preserves pending wrap: %s", async (count) => {
  const actual = screen(10, 3, 20);
  const expected = screen(10, 3, 20, false);

  try {
    await actual.write(`xxxxxxxxxx\x1b[${count}b`);
    expect(actual.terminal.buffer.active.cursorX).toBe(10);
    expect(actual.terminal.buffer.active.cursorY).toBe(0);
    await actual.write("Z");
    await expected.write("xxxxxxxxxxZ");
    expect(actual.text()).toEqual(expected.text());
    expect(actual.terminal.buffer.active.cursorX).toBe(1);
    expect(actual.terminal.buffer.active.cursorY).toBe(1);
  } finally {
    actual.terminal.dispose();
    expected.terminal.dispose();
  }
});

test("an overloaded display finishes its snapshot before taking the next and keeps subsequent output", (): void => {
  const sent: (Buffer | TerminalFrame)[] = [];
  let requests: number = 0;

  const initial: Snapshot = {
    data: Buffer.alloc(terminalOutstandingBytes * 2, "a"),
    cols: 80,
    rows: 24,
    historyLimited: false,
    historySize: 0,
    synchronizedOutput: false,
    inputSeq: 0,
    activity: {},
  };

  const attachment: Attachment = new Attachment("slow", {
    send: (piece) => {
      sent.push(piece);

      return true;
    },
    onClose: () => {},
    requestRedraw: () => {
      requests++;
    },
  });

  attachment.start(initial, 100);
  const overloaded: Buffer = Buffer.alloc(limits.terminalDisplayBytes + 1, "b");

  attachment.output({ type: "output", data: overloaded });
  attachment.output({ type: "output", data: Buffer.from("before capture") });
  expect(requests).toBe(0);
  const initialWindows: number = Math.ceil(initial.data.length / terminalOutstandingBytes);

  for (let window = 0; window < initialWindows; window++) {
    attachment.acknowledge(outputCredit(sent));
  }

  expect(sent.at(-1)).toEqual({ type: "ready" });
  expect(requests).toBe(0);
  attachment.acknowledge(outputCredit(sent));
  expect(requests).toBe(1);
  const publish = attachment.queueRedraw(100);

  attachment.output({ type: "output", data: Buffer.from(" after capture") });
  publish({ ...initial, historyLimited: true, data: Buffer.from("snapshot") });
  attachment.end(0);

  expect(Buffer.concat(sent.filter(Buffer.isBuffer))).toEqual(
    Buffer.concat([initial.data, Buffer.from("snapshot after capture")]),
  );

  expect(sent.filter((piece) => !Buffer.isBuffer(piece))).toMatchObject([
    { type: "restore.begin", historyLimited: false },
    { type: "ready" },
    { type: "restore.begin", historyLimited: true },
    { type: "ready" },
    { type: "ended" },
  ]);
});

test("reverse index preserves wraps only between rows that move together", async (): Promise<void> => {
  const { model, write } = await startObservation({ cols: 4, rows: 5 });

  await write("web/src/main.tsx:42\x1b[2;4r\x1b[2;1H\x1bM");

  expect((await model.observe({})).screen).toEqual([
    { text: "web/", wrapped: false },
    { text: "", wrapped: false },
    { text: "src/", wrapped: false },
    { text: "main", wrapped: true },
    { text: ":42", wrapped: false },
  ]);
});

const filePathAtMargin: string = "src/app.ts";

test.each([
  { name: "IND", advance: "\r\x1bD", wrapped: false },
  { name: "NEL", advance: "\x1bE", wrapped: false },
  { name: "SU", advance: "\x1b[S", wrapped: false },
  { name: "an automatic wrap", advance: filePathAtMargin, wrapped: true },
])(
  "reconnection preserves the file path's line boundary after scrolling with $name",
  async ({ advance, wrapped }: { advance: string; wrapped: boolean }): Promise<void> => {
    const expected: ScreenLine[] = [
      { text: "", wrapped: false },
      { text: "", wrapped: false },
      { text: filePathAtMargin, wrapped: false },
      { text: "x", wrapped },
      { text: "Z", wrapped: false },
    ];

    const cols: number = filePathAtMargin.length;
    const rows: number = expected.length;
    const bottomRow: number = rows - 1;
    const moveToBottom: string = `\x1b[${bottomRow};1H`;
    const region: string = `\x1b[1;${bottomRow}r`;
    const { model, write } = await startObservation({ cols, rows });
    const restored: ReturnType<typeof screen> = screen(cols, rows);
    let snapshot: Snapshot | undefined;

    try {
      await write(`${moveToBottom}${filePathAtMargin}Z${region}${moveToBottom}${advance}x`);

      await model.attach(
        "retained",
        (value: Snapshot): void => {
          snapshot = value;
        },
        (): void => {},
        new AbortController().signal,
      );

      assert.isDefined(snapshot);
      await restored.write(snapshot.data);

      const displayed: ScreenLine[] = restored.text().map(
        (line: ScreenLine): ScreenLine => ({
          text: line.text.trimEnd(),
          wrapped: line.wrapped,
        }),
      );

      expect.soft(displayed).toEqual(expected);
      expect((await model.observe({})).screen).toEqual(expected);
    } finally {
      restored.terminal.dispose();
    }
  },
);

test("a rejected or combining glyph cannot transfer the current style to the preceding cell", async () => {
  const { model, write } = await startObservation({ cols: 12, rows: 4 });

  await write("\x1b[8mA\x1b[0m\u0301");
  const hidden = await model.observe({ attrs: true });

  expect(hidden.screen[0]).toEqual({
    text: "A\u0301",
    wrapped: false,
    attrs: [{ start: 0, end: 1, invisible: true }],
  });

  await write("\r\n\x1b[?7l98765432101\x1b[8m界");
  const visible = await model.observe({ attrs: true });

  expect(visible.screen[1]).toEqual({ text: "98765432101", wrapped: false, attrs: [] });
});

test.each([
  {
    name: "a line feed separating a prompt from a rewritten progress message",
    output: "downloading\r\x1b[Acompleted!\r\n> ",
    resizedCols: 20,
    continuation: "ls",
    expectedLines: ["completed!", "> ls"],
    expectedReport: "\x1b[2;5R",
  },
  {
    name: "an index preserving the original continuation below a rewritten message",
    output: "downloading\r\x1b[Acompleted!\r\x1bD> ",
    resizedCols: 20,
    continuation: "ls",
    expectedLines: ["completed!> ls"],
    expectedReport: "\x1b[1;15R",
  },
  {
    name: "a wide glyph clipped by a narrower alternate screen",
    output: "\x1b[?1049h12345界",
    resizedCols: 6,
    continuation: "!",
    expectedLines: ["12345 ", "!"],
    expectedReport: "\x1b[2;2R",
  },
  {
    name: "a taller alternate screen pulling history into the saved normal screen",
    output: "a\r\nb\r\nc\r\nd\r\ne\r\nf\r\nnano\x1b[?1049hAPP",
    resizedCols: 20,
    resizedRows: 7,
    continuation: "\x1b[?1049l!",
    expectedLines: ["a", "b", "c", "d", "e", "f", "nano!"],
    expectedReport: "\x1b[7;6R",
  },
])("reconnection after $name preserves the next write", async (sample) => {
  const rows = 5;
  const resizedRows = sample.resizedRows ?? rows;
  const { model, write, resizePane, received } = await startObservation({ cols: 10, rows });
  const restored = screen(sample.resizedCols, resizedRows);
  const live: TerminalEvent[] = [];
  let painted: Promise<void> | undefined;

  try {
    await write(sample.output);
    await resizePane(sample.resizedCols, resizedRows);
    const resized = await model.observe({ tail: resizedRows });

    expect(resized.tail?.lines).toEqual([]);

    await model.attach(
      "retained",
      ({ data }) => {
        painted = restored.write(data);
      },
      (event) => live.push(event),
      new AbortController().signal,
    );

    await painted;
    await write(sample.continuation + "\x1b[6n");

    for (const event of live) {
      await apply(restored, event);
    }

    const cli = await model.observe({});
    const active = restored.terminal.buffer.active;

    expect(cli.screen.slice(0, sample.expectedLines.length).map((line) => line.text)).toEqual(
      sample.expectedLines,
    );

    expect(
      sample.expectedLines.map((_, row) =>
        active.getLine(active.baseY + row)?.translateToString(true),
      ),
    ).toEqual(sample.expectedLines);

    await expect.poll(received).toBe(sample.expectedReport);
  } finally {
    restored.terminal.dispose();
  }
});

test.each([
  {
    name: "a prompt wrapping into history",
    lines: ["FGHIJK123", "", "", ""],
    row: 1,
    column: 10,
    temporary: { cols: 6, rows: 4 },
  },
  {
    name: "a prompt on the bottom row",
    lines: ["", "", "", "FGHIJK123"],
    row: 4,
    column: 10,
    temporary: { cols: 6, rows: 4 },
  },
  {
    name: "a cursor beyond the end of the prompt",
    lines: ["", "", "", "FGHI"],
    row: 4,
    column: 10,
    temporary: { cols: 6, rows: 4 },
  },
  {
    name: "content below the cursor",
    lines: ["one", "two", "three", "four", "five", "six"],
    row: 1,
    column: 5,
    temporary: { cols: 12, rows: 3 },
  },
])(
  "an alternate screen resize round trip preserves $name",
  async ({ lines, row, column, temporary }): Promise<void> => {
    const cols = 12;
    const rows = lines.length;

    // ConPTY can add a repaint between resizes, before the next sample reaches tmux.
    const { model, control, write, resizePane, received } = await startObservation({
      output: "literal",
      cols,
      rows,
    });

    await write(lines.join("\r\n") + `\x1b[${row};${column}H\x1b[6n\x1b[?1049h\x1b[HAPP`);
    await resizePane(temporary.cols, temporary.rows);
    await write("\x1b[H\x1b[2KAPP");

    const alternate = await model.observe({ tail: rows });

    expect(alternate.screen[0]?.text).toBe("APP");

    await resizePane(cols, rows);
    await write("\x1b[?1049l\x1b[6n");

    expect(await control.command("capture-pane -p")).toEqual(lines);

    await write("Z\x1b[6n");

    const normal = await model.observe({});
    const position = `\x1b[${row};${column}R`;

    expect(normal.screen[row - 1]?.text).toBe(lines[row - 1]!.padEnd(column - 1) + "Z");
    expect(normal.cursor).toMatchObject({ x: column, y: row - 1 });
    await expect.poll(received).toBe(position + position + `\x1b[${row};${column + 1}R`);
  },
);

test("alternate screen edits preserve the normal screen's continuation from history", async (): Promise<void> => {
  const cols = 6;
  const rows = 4;
  const { model, control, write, resizePane } = await startObservation({ cols, rows });
  const restored = screen(cols, rows);
  let snapshot: Snapshot | undefined;

  try {
    await write("FGHIJK123\r\none\r\ntwo\r\nfoo");
    await write("\x1b[?1049h\x1b[H\x1b[2K1\r\n2\r\n3\r\n4\r\n5");

    const displayLifetime = new AbortController();

    await model.attach(
      "retained",
      (value) => (snapshot = value),
      () => {},
      displayLifetime.signal,
    );

    displayLifetime.abort();
    assert.isDefined(snapshot);
    await restored.write(snapshot.data);

    const normal = restored.terminal.buffer.normal;

    expect(normal.getLine(normal.baseY)?.isWrapped).toBe(true);

    await write("\x1b[?1049l");
    expect((await control.command("capture-pane -p -J -S -"))[0]).toBe("FGHIJK123");

    await resizePane(12, rows);
    const widened = await model.observe({});

    expect(widened.screen.map((line) => line.text)).toEqual(["FGHIJK123", "one", "two", "foo"]);
  } finally {
    restored.terminal.dispose();
  }
});
