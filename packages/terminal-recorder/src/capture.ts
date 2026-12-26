import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { AppError, limits, type TerminalActivity } from "@kiteline/shared/protocol";

export interface Snapshot {
  data: Buffer;
  encoding?: "gzip";
  cols: number;
  rows: number;
  historyLimited: boolean;
  historySize: number;
  synchronizedOutput: boolean;
  inputSeq: number;
  activity: TerminalActivity;
}

const reset = "\x1b[0m\x0f";
const drawingSet = "\x1b)0";

function cursor(x: number, y: number): string {
  return `\x1b[${y + 1};${x + 1}H`;
}

interface CapturedRow {
  advance: string;
  cells: string;
}

const newLine = "\r\n";

function capturedRow(line: string, cols: number): CapturedRow {
  const text = line.slice(2);
  const cells = text.includes("\x1b") || text.includes("\x0e") ? text + reset : text;
  const continuation = line[1];

  switch (continuation) {
    case "-":
      return { advance: newLine, cells };
    case "~":
      // An ideographic space wraps even from the last free column. ECH removes
      // it without changing either the short preceding line or the wrap flag.
      return { advance: `\x1b[${cols}G\u3000\r\x1b[2X`, cells };
    case "+":
      // A leading cursor movement would cancel a pending wrap.
      return { advance: !text || text.startsWith("\x1b") ? " \r\x1b[X" : "", cells };
    default:
      throw new AppError("io_error", "Invalid tmux row continuation");
  }
}

function paintRows(lines: CapturedRow[]): string {
  return lines.map(({ advance, cells }, index) => (index ? advance : "") + cells).join("");
}

function required(properties: Map<string, string>, field: string): string {
  const value = properties.get(field);

  if (value === undefined) {
    throw new AppError("io_error", `Missing tmux snapshot field ${field}`);
  }

  return value;
}

// Save the absolute row before setting the current margins. DECRC clamps
// it to the region in force when the program actually restores the cursor.
function saveCursor(properties: Map<string, string>, slot: "saved" | "normal"): string {
  const saved = /^(?<x>\d+) (?<y>\d+) (?<origin>[01]) (?<wrap>[01])$/.exec(
    required(properties, slot),
  )?.groups;

  if (!saved) {
    throw new AppError("io_error", "Invalid tmux saved cursor");
  }

  let state = saved.origin === "1" ? "\x1b[?6h" : "";

  if (saved.wrap === "0") {
    state += "\x1b[?7l";
  }

  state +=
    cursor(Number(saved.x), Number(saved.y)) + required(properties, `${slot}-style`) + "\x1b7";

  return state + reset + "\x1b(B" + drawingSet + "\x1b[?7h\x1b[?6l";
}

const compress = promisify(gzip);
const replayCompressionLevel: number = 3;

export async function prepareReplay(lines: string[], historyLines: number): Promise<Snapshot> {
  const replay = decodeSnapshot(lines, historyLines);

  if (replay.data.length <= limits.terminalSnapshotBytes) {
    return replay;
  }

  // Only dense colours and very long histories need compression. Keep the
  // ordinary path free of both compression and decompression.
  const data = await compress(replay.data, { level: replayCompressionLevel });

  if (data.length > limits.terminalSnapshotBytes) {
    return decodeSnapshot(lines, historyLines, { maxBytes: limits.terminalSnapshotBytes });
  }

  return { ...replay, data, encoding: "gzip" };
}

interface Capture {
  cols: number;
  rows: number;
  x: number;
  y: number;
  historySize: number;
  usingAlternate: boolean;
  synchronizedOutput: boolean;
  normal: CapturedRow[];
  alternate: CapturedRow[];
  history: CapturedRow[];
  properties: Map<string, string>;
  modes: string;
  keyboardModes: string;
  tabs: string;
  pending: Buffer[];
}

function readCapture(lines: string[]): Capture {
  const header =
    /^screen (?<cols>\d+) (?<rows>\d+) (?<x>\d+) (?<y>\d+) (?<history>\d+) (?<alternate>[01]) (?<synchronized>[01])$/.exec(
      lines[0] ?? "",
    )?.groups;

  if (!header) {
    throw new AppError("io_error", "tmux did not return terminal dimensions");
  }

  const cols = Number(header.cols);
  const rows = Number(header.rows);
  const x = Number(header.x);
  const y = Number(header.y);
  const normal: CapturedRow[] = [];
  const alternate: CapturedRow[] = [];
  const history: CapturedRow[] = [];
  const properties = new Map<string, string>();
  const pending: Buffer[] = [];
  let modes = "";
  let keyboardModes = "";
  let tabs = "\x1b[3g";

  for (const line of lines) {
    if (line[0] === "H") {
      history.push(capturedRow(line, cols));
    } else if (line[0] === "S") {
      normal.push(capturedRow(line, cols));
    } else if (line[0] === "A") {
      alternate.push(capturedRow(line, cols));
    } else if (line.startsWith("mode ")) {
      const mode = line.slice("mode ".length);

      // Key presses during a large redraw must use the application's encoding immediately.
      if (mode === "\x1b[?1h" || mode === "\x1b=") {
        keyboardModes += mode;
      } else {
        modes += mode;
      }
    } else if (line.startsWith("tab ")) {
      const column = Number(line.slice("tab ".length));

      if (!Number.isInteger(column) || column < 0 || column >= cols) {
        throw new AppError("io_error", "Invalid tmux tab stop");
      }

      tabs += cursor(column, 0) + "\x1bH";
    } else if (line.startsWith("pending ")) {
      pending.push(Buffer.from(line.slice("pending ".length), "hex"));
    } else if (line === "oversized") {
      throw new AppError(
        "limit_exceeded",
        "Current terminal screen exceeds the recovery size limit",
      );
    } else {
      const separator = line.indexOf(" ");

      properties.set(line.slice(0, separator), line.slice(separator + 1));
    }
  }

  return {
    cols,
    rows,
    x,
    y,
    historySize: Number(header.history),
    usingAlternate: header.alternate === "1",
    synchronizedOutput: header.synchronized === "1",
    normal,
    alternate,
    history,
    properties,
    modes,
    keyboardModes,
    tabs,
    pending,
  };
}

function replayScreen(capture: Capture, currentRow: CapturedRow): string {
  const { cols, x, y, normal, alternate, properties, modes, tabs } = capture;

  const region = /^(?<top>\d+) (?<bottom>\d+) (?<origin>[01])$/.exec(
    required(properties, "region"),
  )?.groups;

  if (!region) {
    throw new AppError("io_error", "Invalid tmux scroll region");
  }

  let screen = paintRows(normal);

  if (alternate.length) {
    screen += tabs + saveCursor(properties, "normal");
    screen += required(properties, "normal-style") + "\x1b[?1047h";
    screen += "\x1b[H" + reset + "\x1b(B" + drawingSet + paintRows(alternate);
  }

  const title = properties.get("title");

  if (title) {
    screen += `\x1b]2;${title}\x07`;
  }

  const top = Number(region.top);
  const bottom = Number(region.bottom);
  const origin = region.origin === "1";
  const cursorY = origin ? y - top : y;

  screen += tabs + saveCursor(properties, "saved");
  screen += `\x1b[${top + 1};${bottom + 1}r`;
  screen += origin ? "\x1b[?6h" : "\x1b[?6l";

  // CUP clamps to the last column. Printing it leaves the cursor pending wrap.
  const atMargin = x >= cols;

  if (atMargin) {
    screen += cursor(0, cursorY) + currentRow.cells;
  } else {
    screen += cursor(x, cursorY);
  }

  screen += "\x1b[?2026l" + modes + required(properties, "style");

  return screen;
}

export function parseTerminalActivity(value: string): TerminalActivity {
  const times = /^(?<input>\d+) (?<output>\d+)$/.exec(value)?.groups;

  if (!times) {
    throw new AppError("io_error", "Invalid tmux activity times");
  }

  const lastInputAt: number = Number(times.input);
  const lastOutputAt: number = Number(times.output);

  return {
    lastInputAt: lastInputAt || undefined,
    lastOutputAt: lastOutputAt || undefined,
  };
}

export function decodeSnapshot(
  lines: string[],
  historyLines: number,
  {
    maxBytes = limits.terminalReplayBytes,
    scrollback = historyLines,
  }: { maxBytes?: number; scrollback?: number } = {},
): Snapshot {
  const capture = readCapture(lines);
  const { cols, rows, history, pending } = capture;
  const historySize = Math.min(historyLines, capture.historySize);
  const active = capture.usingAlternate ? capture.alternate : capture.normal;
  const currentRow = active[capture.y];
  const firstRow = capture.normal[0];

  if (!firstRow || !currentRow || active.length !== rows) {
    throw new AppError("io_error", "Incomplete terminal snapshot");
  }

  const input = required(capture.properties, "input");
  const inputSeq = Number(input);

  if (!input || !Number.isSafeInteger(inputSeq) || inputSeq < 0) {
    throw new AppError("io_error", "Invalid tmux input position");
  }

  const screen = replayScreen(capture, currentRow);
  // A resize can interrupt an escape sequence. Cancel it before resetting the existing display.
  // Keep rendered history out of view while replacing an existing layout.
  const prefix = "\x18\x1bc\x1b[?2026h" + capture.keyboardModes + drawingSet;
  const end = Buffer.concat([Buffer.from(screen), ...pending]);
  let remaining = maxBytes - Buffer.byteLength(prefix) - end.length;

  if (remaining < 0) {
    throw new AppError("limit_exceeded", "Current terminal screen exceeds the recovery size limit");
  }

  const kept: string[] = [];
  let next = firstRow;

  for (const line of history) {
    const row = line.cells + next.advance;

    remaining -= Buffer.byteLength(row);
    if (remaining < 0) {
      break;
    }

    kept.push(row);
    next = line;
  }

  // A full scrollback may begin in the middle of a wrapped logical line.
  // Trigger a wrap from a predecessor that will be evicted on the last row.
  const margin = `\x1b[${cols}G  \r\x1b[X`;

  const wrap =
    kept.length === scrollback && next.advance !== newLine && remaining >= margin.length
      ? margin
      : "";

  return {
    cols,
    rows,
    historySize,
    synchronizedOutput: capture.synchronizedOutput,
    inputSeq,
    activity: parseTerminalActivity(required(capture.properties, "activity")),
    historyLimited: kept.length < historySize,
    data: Buffer.concat([Buffer.from(prefix + wrap + kept.reverse().join("")), end]),
  };
}
