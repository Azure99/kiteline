import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { AppError, limits } from "@kiteline/shared/protocol";

export interface Snapshot {
  data: Buffer;
  encoding?: "gzip";
  cols: number;
  rows: number;
  historyLimited: boolean;
  historySize: number;
  synchronizedOutput: boolean;
  inputSeq: number;
}

const reset = "\x1b[0m\x0f";
const drawingSet = "\x1b)0";

function cursor(x: number, y: number): string {
  return `\x1b[${y + 1};${x + 1}H`;
}

function cellRow(line: string): string {
  const text = line.slice(2);

  return text.includes("\x1b") || text.includes("\x0e") ? text + reset : text;
}

// tmux reports whether this row continues the preceding one. Keep soft wraps
// intact so that later resizes reflow the same lines.
function paintRows(lines: string[]): string {
  return lines
    .map((line, index) => {
      const newline = index && line[1] !== "+" ? "\r\n" : "";

      return newline + cellRow(line);
    })
    .join("");
}

const compress = promisify(gzip);

export async function prepareReplay(lines: string[], historyLines: number): Promise<Snapshot> {
  const replay = decodeSnapshot(lines, historyLines);

  if (replay.data.length <= limits.terminalSnapshotBytes) {
    return replay;
  }

  // Only dense colours and very long histories need compression. Keep the
  // ordinary path free of both compression and decompression.
  const data = await compress(replay.data, { level: 1 });

  if (data.length > limits.terminalSnapshotBytes) {
    return decodeSnapshot(lines, historyLines, { maxBytes: limits.terminalSnapshotBytes });
  }

  return { ...replay, data, encoding: "gzip" };
}

export function decodeSnapshot(
  lines: string[],
  historyLines: number,
  {
    maxBytes = limits.terminalReplayBytes,
    scrollback = historyLines,
  }: { maxBytes?: number; scrollback?: number } = {},
): Snapshot {
  const header =
    /^screen (?<cols>\d+) (?<rows>\d+) (?<x>\d+) (?<y>\d+) (?<visible>[01]) (?<history>\d+) (?<alternate>[01]) (?<synchronized>[01])$/.exec(
      lines[0] ?? "",
    )?.groups;

  if (!header) {
    throw new AppError("io_error", "tmux did not return terminal dimensions");
  }

  const cols = Number(header.cols);
  const rows = Number(header.rows);
  const x = Number(header.x);
  const y = Number(header.y);
  const historySize = Math.min(historyLines, Number(header.history));
  const normal: string[] = [];
  const alternate: string[] = [];
  const history: string[] = [];
  const properties = new Map<string, string>();
  const pending: Buffer[] = [];
  let modes = "";
  let tabs = "\x1b[3g";

  for (const line of lines) {
    if (line[0] === "H") {
      history.push(line);
    } else if (line[0] === "S") {
      normal.push(line);
    } else if (line[0] === "A") {
      alternate.push(line);
    } else if (line.startsWith("mode ")) {
      modes += line.slice("mode ".length);
    } else if (line.startsWith("tab ")) {
      tabs += cursor(Number(line.slice("tab ".length)), 0) + "\x1bH";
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

  const active = header.alternate === "1" ? alternate : normal;

  if (active.length !== rows) {
    throw new AppError("io_error", "Incomplete terminal snapshot");
  }

  const [top, bottom, origin] = properties.get("region")!.split(" ").map(Number);
  const [savedX, savedY, savedOrigin, savedWrap] = properties.get("saved")!.split(" ").map(Number);

  let saveCursor = savedOrigin ? "\x1b[?6h" : "";

  if (!savedWrap) {
    saveCursor += "\x1b[?7l";
  }

  saveCursor += cursor(savedX!, savedY! - (savedOrigin ? top! : 0));

  saveCursor +=
    properties.get("saved-style") + "\x1b7" + reset + "\x1b(B" + drawingSet + "\x1b[?7h\x1b[?6l";

  let screen = paintRows(normal);
  const title = properties.get("title");

  if (alternate.length) {
    screen += tabs;
    const position = properties.get("normal");

    if (position) {
      const [normalX, normalY] = position.split(" ").map(Number);

      screen += cursor(normalX!, normalY!) + properties.get("normal-style") + "\x1b[?1049h";
    } else {
      screen += saveCursor + "\x1b[?1047h";
    }

    screen += "\x1b[H" + reset + drawingSet + paintRows(alternate);
  }

  if (title) {
    screen += `\x1b]2;${title}\x07`;
  }

  screen += tabs + `\x1b[${top! + 1};${bottom! + 1}r`;
  screen += saveCursor;
  screen += origin ? "\x1b[?6h" : "\x1b[?6l";
  const cursorY = y - (origin ? top! : 0);

  // CUP clamps to the last column. Printing it leaves the cursor pending wrap.
  const last = properties.get("last");
  const atMargin = x >= cols;

  if (atMargin) {
    screen += cursor(0, cursorY) + cellRow(active[y]!);
  } else {
    screen += cursor(x, cursorY);
  }

  screen += modes + properties.get("style");

  if (last && x > 0 && !atMargin && !modes.includes("\x1b[4h")) {
    const width = Number(last[0]);

    screen += cursor(x - width, cursorY) + last.slice(2);
  }

  const prefix = "\x1bc" + drawingSet;
  const end = Buffer.concat([Buffer.from(screen), ...pending]);
  let remaining = maxBytes - Buffer.byteLength(prefix) - end.length;

  if (remaining < 0) {
    throw new AppError("limit_exceeded", "Current terminal screen exceeds the recovery size limit");
  }

  const kept: string[] = [];
  let next = normal[0]!;

  for (const line of history) {
    const row = cellRow(line) + (next[1] === "+" ? "" : "\r\n");

    remaining -= Buffer.byteLength(row);
    if (remaining < 0) {
      break;
    }

    kept.push(row);
    next = line;
  }

  // A full scrollback may begin in the middle of a wrapped logical line.
  // Trigger a wrap from a predecessor that will be evicted on the last row.
  const margin = `\x1b[${cols}G `;

  const wrap =
    kept.length === scrollback && next[1] === "+" && next.length > 2 && remaining >= margin.length
      ? margin
      : "";

  return {
    cols,
    rows,
    historySize,
    synchronizedOutput: header.synchronized === "1",
    inputSeq: Number(properties.get("input")),
    historyLimited: kept.length < historySize,
    data: Buffer.concat([Buffer.from(prefix + wrap + kept.reverse().join("")), end]),
  };
}
