import { expect, test } from "vitest";
import headless from "@xterm/headless";
import { limits } from "@kiteline/shared/protocol";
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
  const model = await startObservation({ cols: 40, rows: 4 });

  try {
    await model.write(
      Buffer.from(
        "\x1b[?1049h" +
          Array.from(
            { length: 4 },
            (_, y) => `\x1b[${y + 1};1H${"original".padEnd(20, ".")}OLD_TAIL_${y}`,
          ).join(""),
      ),
    );

    await model.resizePane(12, 4);

    await model.write(
      Buffer.from(
        "\x1b[1;1H\x1b[31m中文A  \x1b[0m\x1b[K" +
          "\x1b[2;1HROW2  \x1b[K\x1b[3;1Hthird\x1b[K\x1b[4;1Hlast\x1b[K",
      ),
    );

    const observed = await model.observe({ attrs: true });

    expect(observed.screen.map((line) => line.text)).toEqual([
      "中文A  ",
      "ROW2  ",
      "third",
      "last",
    ]);

    expect(observed.screen[0]!.attrs).toEqual([{ start: 0, end: 7, fg: { palette: 1 } }]);

    expect(observed.screen.flatMap((line) => line.attrs ?? []).every((run) => run.end <= 12)).toBe(
      true,
    );
  } finally {
    await model.dispose();
  }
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
  const model = await startObservation({ cols: 80, rows: 24 });

  const restored = screen();
  let snapshot!: Snapshot;
  const live: TerminalEvent[] = [];

  try {
    await model.write(Buffer.from("BEFORE\r\n"));
    for (const byte of Buffer.from("\x1bk窗口标题")) {
      await model.write(Buffer.from([byte]));
    }

    await model.attach(
      "retained",
      (value) => (snapshot = value),
      (event) => live.push(event),
      new AbortController().signal,
    );

    for (const byte of Buffer.from("\x1b\\AFTER\r\n")) {
      await model.write(Buffer.from([byte]));
    }

    await restored.write(snapshot.data);
    for (const event of live) {
      await apply(restored, event);
    }

    for (const terminal of [restored.terminal]) {
      expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe("BEFORE");
      expect(terminal.buffer.active.getLine(1)?.translateToString(true)).toBe("AFTER");
    }
  } finally {
    await model.dispose();
    restored.terminal.dispose();
  }
});

test("snapshots replay the latest window title to a new display", async () => {
  const model = await startObservation({ cols: 80, rows: 24 });

  const restore = async (history: "retained" | "screen") => {
    let snapshot!: Snapshot;

    const detach = await model.attach(
      history,
      (value) => (snapshot = value),
      () => {},
      new AbortController().signal,
    );

    detach();
    const restored = screen();
    const titles: string[] = [];

    restored.terminal.onTitleChange((title) => titles.push(title));
    await restored.write(snapshot.data);

    restored.terminal.dispose();

    return titles;
  };

  try {
    await model.write(Buffer.from("\x1b]2;Codex · 等待确认\x07prompt> "));
    expect(await restore("retained")).toEqual(["Codex · 等待确认"]);
    expect(await restore("screen")).toEqual(["Codex · 等待确认"]);
    // An incomplete control sequence must not delay the latest title.
    await model.write(Buffer.from("\x1b]2;Updated title\x07\x1b["));
    expect((await restore("retained")).at(-1)).toBe("Updated title");
    await model.write(Buffer.from("0m"));
    expect(await restore("retained")).toEqual(["Updated title"]);
    await model.write(Buffer.from("\x1b]2;\x07"));
    expect(await restore("retained")).toEqual([]);
  } finally {
    await model.dispose();
  }
});

test("recovery respects the ACK window before ready, live output, resize and end", () => {
  const sent: (Buffer | TerminalFrame)[] = [];
  let closed = false;

  const attachment = new Attachment(
    "window",
    (piece) => {
      sent.push(piece);

      return true;
    },
    () => (closed = true),
  );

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

  const attachment = new Attachment(
    "small",
    (piece) => {
      sent.push(piece);

      return true;
    },
    () => {},
  );

  attachment.start(
    {
      data: Buffer.alloc(0),
      cols: 80,
      rows: 24,
      historyLimited: false,
      historySize: 0,
      synchronizedOutput: false,
      inputSeq: 0,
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

test.each([
  { name: "ASCII", prefix: "A" },
  { name: "DEC", prefix: "\x1b(0q" },
  { name: "wide", prefix: "界" },
  { name: "pending wrap", prefix: "x".repeat(20) },
])("REP after restoring $name matches continuous output", async ({ prefix }) => {
  const model = await startObservation({ cols: 20, rows: 6 });
  const restored = screen(20, 6, 100);
  const continuous = screen(20, 6, 100);
  let snapshot!: Snapshot;
  const live: TerminalEvent[] = [];

  try {
    await model.write(Buffer.from("\x1b[31mold\r\n".repeat(8) + "\x1b[0m" + prefix));

    await model.attach(
      "retained",
      (value) => (snapshot = value),
      (event) => live.push(event),
      new AbortController().signal,
    );

    expect(snapshot.data.toString()).toContain("old");
    await restored.write(snapshot.data);
    await continuous.write("\x1b[31mold\r\n".repeat(8) + "\x1b[0m" + prefix);
    for (const suffix of ["\x1b[2147483647b", "Z\r\nAFTER"]) {
      await continuous.write(suffix);
      await model.write(Buffer.from(suffix));
      for (const event of live.splice(0)) {
        await apply(restored, event);
      }

      expect(restored.text()).toEqual(continuous.text());
      const actual = restored.terminal.buffer.active;
      const expected = continuous.terminal.buffer.active;

      expect([actual.cursorX, actual.cursorY, actual.baseY, actual.length]).toEqual([
        expected.cursorX,
        expected.cursorY,
        expected.baseY,
        expected.length,
      ]);

      for (let row = 0; row < expected.length; row++) {
        expect(actual.getLine(row)?.isWrapped).toBe(expected.getLine(row)?.isWrapped);
      }

      expect(restored.terminal.modes).toEqual(continuous.terminal.modes);
    }
  } finally {
    await model.dispose();
    restored.terminal.dispose();
    continuous.terminal.dispose();
  }
});

test("only display backlogs carry the slow display retry reason", () => {
  for (const blockedSend of [false, true]) {
    const frames: TerminalFrame[] = [];

    const attachment = new Attachment(
      "slow",
      (piece) => {
        if (!Buffer.isBuffer(piece)) {
          frames.push(piece);
        }

        return !blockedSend;
      },
      () => {},
    );

    attachment.start(
      {
        data: Buffer.alloc(0),
        cols: 80,
        rows: 24,
        historyLimited: false,
        historySize: 0,
        synchronizedOutput: false,
        inputSeq: 0,
      },
      0,
    );

    attachment.output({
      type: "output",
      data: Buffer.alloc(blockedSend ? 1 : limits.terminalDisplayBytes + 1, 120),
    });

    expect(frames.at(-1)).toMatchObject({
      type: "error",
      code: "limit_exceeded",
      details: { reason: "slow_display" },
    });

    attachment.close();
  }
});

test.each([
  { query: "", name: "without a cursor query" },
  { query: "\x1b[6n", name: "after reporting the last column" },
])("pending wrap survives a reconnect $name", async ({ query }) => {
  const terminal = await startObservation({ cols: 10, rows: 4 });
  const display = screen(10, 4);
  const live: TerminalEvent[] = [];
  let snapshot!: Snapshot;

  try {
    await terminal.write("\x1b[?7l\x1b[2;3H\x1b7\x1b[?7h\x1b[3;1HTEST\x1b8!0123456789" + query);

    await terminal.attach(
      "retained",
      (value) => {
        snapshot = value;
      },
      (event) => live.push(event),
      new AbortController().signal,
    );

    await display.write(snapshot.data);
    expect(display.terminal.buffer.active.cursorX).toBe(10);

    await terminal.write("\x1b[?7hB\x1b[6n");
    for (const event of live) {
      await apply(display, event);
    }

    expect(display.text()[2]?.text.trim()).toBe("BEST");

    expect(await terminal.observe({})).toMatchObject({
      cursor: { x: 1, y: 2 },
      screen: [{}, {}, { text: "BEST" }, {}],
    });

    const before = query ? "\x1b[2;10R" : "";

    await expect.poll(terminal.received).toBe(before + "\x1b[3;2R");
  } finally {
    display.terminal.dispose();
  }
});
