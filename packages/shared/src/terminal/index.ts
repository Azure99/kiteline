import { Unicode11Addon } from "@xterm/addon-unicode11";

interface Disposable {
  dispose(): void;
}

interface BufferState {
  x: number;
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
    buffers: { normal: BufferState; resize(cols: number, rows: number): void };
    scroll(attr: unknown): void;
  };
  _inputHandler: {
    _parser: {
      _transitions: { add(code: number, state: number, action: number, next: number): void };
    };
    _eraseAttrData(): unknown;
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
  options: { disableStdin?: boolean; scrollback?: number };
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

export function initializeTerminalUnicode(terminal: {
  loadAddon(addon: Unicode11Addon): void;
  unicode: { activeVersion: string };
}) {
  terminal.loadAddon(new Unicode11Addon());
  terminal.unicode.activeVersion = "11";
}

// These private APIs belong to the fixed terminal profile; upgrade both consumers together.
export function adaptTerminalProfile(terminal: AdaptableTerminal) {
  const internal = core(terminal);
  const input = internal._inputHandler;

  // The alternate screen keeps the saved main cursor in screen coordinates.
  // Reflow of a full history in xterm otherwise moves DECRC to the bottom row.
  const buffers = internal._bufferService.buffers;
  const resize = buffers.resize;

  buffers.resize = function (cols, rows) {
    const normal = buffers.normal;
    const savedRow = normal.savedY - normal.ybase;

    resize.call(this, cols, rows);
    if (internal._bufferService.buffer !== normal && normal.ybase === terminal.options.scrollback) {
      normal.savedY = normal.ybase + Math.max(0, savedRow);
    }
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
      const before = buffer.ybase;

      internal._bufferService.scroll(internal._inputHandler._eraseAttrData());
      buffer.savedY += buffer.ybase - before;
    }

    internal._inputHandler.markRangeDirty(buffer.scrollTop, buffer.scrollBottom);

    return true;
  });
}

export function forwardUserInput(terminal: AdaptableTerminal, send: (data: string) => void) {
  const service = core(terminal).coreService;
  const original = service.triggerDataEvent;

  service.triggerDataEvent = function (data, wasUserInput) {
    if (wasUserInput === true && !terminal.options.disableStdin) {
      send(data);
    }

    original.call(this, data, wasUserInput);
  };
}

export function freezeMouse(terminal: object) {
  core(terminal).mouseStateService.activeProtocol = "NONE";
}

export function normalizePaste(text: string) {
  return text.replace(/\r?\n/g, "\r").replaceAll("\x1b", "\u241b");
}
