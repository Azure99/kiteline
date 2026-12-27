import { terminalProfile } from "../protocol/index.js";
import widthRanges from "./widths.json" with { type: "json" };

interface Disposable {
  dispose(): void;
}

interface CellAttributes {
  fg: number;
  bg: number;
  extended: object;
}

interface BufferState {
  x: number;
  y: number;
  getNullCell(): CellAttributes;
  lines: {
    get(row: number):
      | {
          getWidth(column: number): number;
          hasContent(column: number): boolean;
          addCodepointToCell(column: number, codepoint: number, width: number): void;
          setCellFromCodepoint(
            column: number,
            codepoint: number,
            width: number,
            attrs: CellAttributes,
          ): void;
        }
      | undefined;
  };
  scrollTop: number;
  scrollBottom: number;
  ybase: number;
  savedY: number;
}

interface CsiParameters {
  params: Int32Array;
}

interface TerminalCore {
  _bufferService: {
    buffer: BufferState;
    buffers: { normal: BufferState };
    scroll(attr: CellAttributes, wrapped?: boolean): void;
  };
  _inputHandler: {
    _parser: {
      precedingJoinState: number;
      _transitions: { add(code: number, state: number, action: number, next: number): void };
    };
    print(data: Uint32Array, start: number, end: number): void;
    _eraseAttrData(): CellAttributes;
    markRangeDirty(start: number, end: number): void;
    scrollUp(params: CsiParameters): boolean;
    scrollDown(params: CsiParameters): boolean;
    insertLines(params: CsiParameters): boolean;
    deleteLines(params: CsiParameters): boolean;
    repeatPrecedingCharacter(params: CsiParameters): boolean;
  };
  coreService: { triggerDataEvent(data: string, wasUserInput?: boolean): void };
  mouseStateService: { activeProtocol: string };
}

interface AdaptableTerminal {
  cols: number;
  rows: number;
  parser: {
    registerCsiHandler(
      id: { final: string },
      handler: (params: (number | number[])[]) => boolean,
    ): Disposable;
  };
  modes: { readonly wraparoundMode: boolean };
  options: { disableStdin?: boolean };
}

function core(terminal: object) {
  return (terminal as { _core: TerminalCore })._core;
}

export function terminalOptions(historyLines: number) {
  return {
    allowProposedApi: true,
    scrollback: historyLines,
    vtExtensions: { win32InputMode: false, kittyKeyboard: false },
  };
}

const unicodeCodePointCount = 0x110000;
// Keep untouched pages zero-filled. Most code points take one cell.
const widthAdjustments = new Int8Array(unicodeCodePointCount);

for (const { first, last, width } of widthRanges) {
  widthAdjustments.fill(width - 1, first, last + 1);
}

// xterm's UnicodeService encodes "join previous" in bit 0 and width in bits 1–2.
const joinPrevious = 1;
const widthShift = 1;

const terminalUnicode = {
  version: terminalProfile,
  wcwidth(codepoint: number): 0 | 1 | 2 {
    const adjustment = widthAdjustments[codepoint];

    if (adjustment === -1) {
      return 0;
    }

    return adjustment === 1 ? 2 : 1;
  },
  charProperties(codepoint: number, preceding: number): number {
    const width = this.wcwidth(codepoint);

    return width === 0 ? preceding | joinPrevious : width << widthShift;
  },
};

export function initializeTerminalUnicode(terminal: {
  unicode: { activeVersion: string; register(provider: typeof terminalUnicode): void };
}): void {
  terminal.unicode.register(terminalUnicode);
  terminal.unicode.activeVersion = terminalUnicode.version;
}

// Readline may print a lone ZWJ or variation selector after a carriage return.
// tmux combines with a preceding cell (including a blank) and ignores it at column zero.
function adaptCellWrites(terminal: AdaptableTerminal, internal: TerminalCore): void {
  const input = internal._inputHandler;
  const print = input.print;
  const softHyphen = 0xad;
  const space = 0x20;

  input.print = function (data, start, end) {
    const buffer = internal._bufferService.buffer;
    const cols = terminal.cols;
    const wrap = terminal.modes.wraparoundMode;

    while (start < end) {
      const codepoint = data[start]!;
      const width = terminalUnicode.wcwidth(codepoint);

      if (codepoint === softHyphen) {
        start++;
        continue;
      }

      if (width === 0) {
        const line = buffer.lines.get(buffer.ybase + buffer.y);
        const previous = buffer.x - 1;

        if (buffer.x === 0 || line?.getWidth(previous) === 2) {
          start++;
          continue;
        }

        if (line?.getWidth(previous) === 1 && !line.hasContent(previous)) {
          line.addCodepointToCell(previous, space, 1);
        }
      } else if (!wrap && buffer.x >= cols - 1) {
        buffer.x = cols - 1;

        if (width === 2) {
          input._parser.precedingJoinState = 0;
          start++;
          continue;
        }

        const line = buffer.lines.get(buffer.ybase + buffer.y);

        if (line?.getWidth(buffer.x - 1) === 2) {
          line.setCellFromCodepoint(buffer.x - 1, space, 1, buffer.getNullCell());
        }
      }

      // Without wrapping, stop before the first possible overflow so that
      // a discarded wide glyph cannot damage the preceding cell or start REP.
      const safeLength = Math.max(1, Math.floor((cols - buffer.x) / 2));
      const next = wrap ? end : Math.min(end, start + safeLength);

      print.call(this, data, start, next);
      start = next;
    }
  };
}

// These private APIs belong to the fixed terminal profile; upgrade both consumers together.
export function adaptTerminalProfile(terminal: AdaptableTerminal) {
  const internal = core(terminal);
  const input = internal._inputHandler;

  adaptCellWrites(terminal, internal);

  // tmux saves a screen row. xterm stores it relative to the entire history.
  const service = internal._bufferService;
  const scroll = service.scroll;

  service.scroll = function (attr, wrapped) {
    const buffer = service.buffer;
    const before = buffer.ybase;

    scroll.call(this, attr, wrapped);
    buffer.savedY += buffer.ybase - before;
  };

  // ESC k names a tmux window. Consume it with xterm's streaming discard-string state.
  // ESCAPE=1, IGNORE=0, DCS_IGNORE=11; this table is shared by all terminals in the module.
  input._parser._transitions.add(0x6b, 1, 0, 11);
  for (const name of [
    "scrollUp",
    "scrollDown",
    "insertLines",
    "deleteLines",
    "repeatPrecedingCharacter",
  ] as const) {
    const original = input[name];

    input[name] = function (params) {
      const buffer = internal._bufferService.buffer;

      const maximum =
        name === "repeatPrecedingCharacter"
          ? terminal.cols - buffer.x
          : buffer.scrollBottom - buffer.scrollTop + 1;

      // tmux 3.4 bounds counts by the remaining columns or scroll region height.
      if (maximum <= 0) {
        return true;
      }

      if (
        name === "repeatPrecedingCharacter" &&
        input._parser.precedingJoinState >> widthShift === 0
      ) {
        return true;
      }

      const count = params.params[0]!;

      params.params[0] = Math.min(count || 1, maximum);
      try {
        return original.call(this, params);
      } finally {
        params.params[0] = count;
      }
    };
  }

  terminal.parser.registerCsiHandler({ final: "S" }, (params) => {
    const buffer = internal._bufferService.buffer;

    if (buffer !== internal._bufferService.buffers.normal || buffer.scrollTop !== 0) {
      return false;
    }

    const count = Math.min(
      typeof params[0] === "number" ? params[0] || 1 : 1,
      buffer.scrollBottom - buffer.scrollTop + 1,
    );

    for (let index = 0; index < count; index++) {
      service.scroll(input._eraseAttrData());
    }

    internal._inputHandler.markRangeDirty(buffer.scrollTop, buffer.scrollBottom);

    return true;
  });
}

export function forwardUserInput(
  terminal: AdaptableTerminal,
  send: (data: string, onSent?: () => void) => void,
): (data: string, onSent: () => void) => void {
  const service = core(terminal).coreService;
  const original = service.triggerDataEvent;

  function forward(data: string, wasUserInput?: boolean, onSent?: () => void): void {
    if (wasUserInput === true && !terminal.options.disableStdin) {
      send(data, onSent);
    }

    original.call(service, data, wasUserInput);
  }

  // Terminal.input delegates to this same hook. Buffered text carries its own send callback.
  service.triggerDataEvent = forward;

  return (data: string, onSent: () => void): void => {
    const wasUserInput = true;

    forward(data, wasUserInput, onSent);
  };
}

export function freezeMouse(terminal: object) {
  core(terminal).mouseStateService.activeProtocol = "NONE";
}

export function normalizePaste(text: string) {
  return text.replace(/\r?\n/g, "\r").replaceAll("\x1b", "\u241b");
}
