import { versionedPath } from "@kiteline/shared/protocol/client";
import { Terminal } from "@xterm/xterm";
import { FitAddon, type ITerminalDimensions } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { deviceServiceLink } from "../lib/device-service";
import { appModifier } from "../lib/app-modifier";
import type { BrowserTerminalInput } from "@kiteline/shared/protocol/ipc";
import { terminalOutputCost } from "@kiteline/shared/protocol/ipc";
import { integer, limits, record, type TerminalMeta } from "@kiteline/shared/protocol";
import {
  forwardUserInput,
  freezeMouse,
  normalizePaste,
  adaptTerminalProfile,
  terminalOptions,
  initializeTerminalUnicode,
} from "@kiteline/shared/terminal";
import { ApiError, cancelChannel } from "../lib/api";
import { i18n } from "../i18n";
import { retainReadonlyViewport } from "./clipped-screen";
import { isMobile } from "../lib/use-mobile";
import type { TerminalLayoutFit } from "./layout-fit";
import { isKeyboardOpen } from "../lib/viewport";
import { KeyboardViewport } from "./keyboard-viewport";
import { AuxiliaryInput, type Modifiers } from "./auxiliary-input";
import { openTerminalChannel, TerminalConnection } from "./connection";
import { terminalKeyboard } from "./keyboard-input";

const maxReceivedDimension = 10_000;
const fontSizeKey = "kiteline.terminal-font-size";
const clampFontSize = (value: number) => Math.max(10, Math.min(24, value));
const encoder = new TextEncoder();

export interface DisplayState {
  status: "connecting" | "ready" | "ended" | "error";
  error?: unknown;
  notice?: "connectionLost" | "inputLimit" | "pasteLimit";
  exitCode?: number | null;
  /** Ended because a session list no longer has it, not because an end frame arrived. */
  missing?: boolean;
  historyLimited?: boolean;
}
export interface TerminalTarget {
  deviceId: string;
  workspaceId: string;
  sessionId: string;
}
export type ProgramCopyRequest = { text: string } | { error: unknown };

interface MeasuredViewport extends ITerminalDimensions {
  width: number;
  height: number;
  font: number;
}

interface DisplayOptions {
  host: HTMLElement;
  target: TerminalTarget;
  history?: "retained" | "screen";
  events: {
    state: (state: DisplayState) => void;
    inputChanged?: () => void;
    input?: () => void;
    opened?: (terminal: Terminal) => void;
    title?: (title: string) => void;
    reading?: (value: boolean) => void;
    modifiers?: (value: Modifiers) => void;
    copyRequest?: (request: ProgramCopyRequest) => void;
  };
}

export class TerminalDisplay {
  terminal?: Terminal;
  private fitAddon = new FitAddon();
  private socket?: WebSocket;
  private connection: TerminalConnection;
  private meta?: TerminalMeta;
  private observer: ResizeObserver;
  private queue: Promise<unknown> = Promise.resolve();
  private parsed: Promise<void> = Promise.resolve();
  // Stop new frames and input together, while already received output drains unless the display
  // failed.
  private stopped = false;
  private disposed = false;
  private snapshotRemaining = 0;
  private replay?: {
    writer: WritableStreamDefaultWriter<BufferSource>;
    parsed: Promise<void>;
  };

  private consumed = 0;
  private suppressedButton?: number;
  private passivePointer?: Event;
  private proposed?: ITerminalDimensions;
  private effective?: MeasuredViewport;
  private layoutFit?: TerminalLayoutFit;
  private keyboardViewport?: KeyboardViewport;
  private keyboard?: ReturnType<typeof terminalKeyboard>;
  private auxiliary?: AuxiliaryInput;
  private cleanups: (() => void)[] = [];
  state: DisplayState = { status: "connecting" };
  constructor(private options: DisplayOptions) {
    const { host, history = "retained" } = options;

    this.observer = new ResizeObserver(() => this.syncViewportAndInput());
    this.observer.observe(host);
    window.addEventListener("kiteline:viewport", this.viewportChanged);
    host.addEventListener("paste", this.onPaste, true);
    host.addEventListener("mousedown", this.onPress, true);
    host.addEventListener("mouseup", this.onRelease, true);
    host.addEventListener("mousemove", this.onPassivePointer, true);
    host.addEventListener("wheel", this.onPassivePointer, true);

    this.connection = new TerminalConnection({
      open: (signal) =>
        openTerminalChannel(
          this.options.target.deviceId,
          {
            workspaceId: this.options.target.workspaceId,
            sessionId: this.options.target.sessionId,
            history,
          },
          signal,
        ),
      socket: (channel) => {
        this.meta = channel.meta;

        const url = new URL(
          versionedPath(`/api/channels/${encodeURIComponent(channel.channelId)}/terminal`),
          location.href,
        );

        url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
        const socket = new WebSocket(url);

        socket.binaryType = "arraybuffer";
        this.socket = socket;

        return socket;
      },
      cancel: (channelId) => {
        void cancelChannel(channelId).catch(() => {});
      },
      message: (data) => this.receive(data),
      failed: (error, { transport }) => (transport ? this.disconnected() : this.fail(error)),
    });

    void this.connection.start();
  }

  private change(state: DisplayState) {
    this.state = state;
    if (!this.disposed) {
      this.options.events.state(state);
    }
  }

  private get ready() {
    return this.state.status === "ready" && !this.disposed;
  }

  get acceptsInput() {
    return this.ready && !this.stopped;
  }

  private receive(data: ArrayBuffer | string): void {
    if (this.disposed || this.stopped) {
      return;
    }

    try {
      if (data instanceof ArrayBuffer) {
        const bytes = new Uint8Array(data);

        this.queue = this.queue
          .then(() => this.output(bytes))
          .catch(async (error: unknown) => {
            // A failed submission still waits for earlier writes and their acknowledgements.
            await this.parsed;
            this.fail(error);
          });
      } else {
        const frame = record(JSON.parse(data));
        const credit = terminalOutputCost(encoder.encode(data).length);
        const countsTowardCredit = frame.type !== "input.error" && frame.type !== "error";

        if (frame.type === "ended" || frame.type === "error") {
          this.stopReceiving();
        }

        this.queue = this.queue
          .then(async () => {
            await this.parsed;
            if (this.disposed || this.state.status === "error") {
              return;
            }

            await this.frame(frame);
            if (countsTowardCredit) {
              this.acknowledge(credit);
            }
          })
          .catch((error: unknown) => this.fail(error));
      }
    } catch (error) {
      this.fail(error);
    }
  }

  disconnect(): void {
    this.connection.disconnect();
  }

  async disconnectAndRetainScreen(): Promise<void> {
    this.disconnect();
    this.retainScreen();
    this.observer.disconnect();
    // Output already handed to the parser must settle before its buffer is trimmed.
    await this.queue;
    await this.parsed;
    if (this.disposed || !this.terminal) {
      return;
    }

    this.retainScreen();
    this.terminal.options.scrollback = 0;
    this.terminal.options.cursorBlink = false;
    this.scrollToBottom();
  }

  private stopReceiving() {
    const wasAcceptingInput = this.acceptsInput;

    this.stopped = true;
    if (this.terminal) {
      this.terminal.options.disableStdin = true;
    }

    if (wasAcceptingInput) {
      this.options.events.inputChanged?.();
    }
  }

  private disconnected(): void {
    if (this.stopped || this.disposed) {
      return;
    }

    this.stopReceiving();

    this.queue = this.queue.then(async () => {
      await this.parsed;
      if (this.disposed || this.state.status === "error") {
        return;
      }

      this.change({
        ...this.state,
        status: "error",
        notice: "connectionLost",
        error: undefined,
      });
    });
  }

  private frame(frame: Record<string, unknown>): void {
    switch (frame.type) {
      case "restore.begin": {
        if (this.terminal) {
          throw new Error("Invalid terminal restoration boundary");
        }

        this.snapshotRemaining = integer(
          frame.snapshotBytes,
          "snapshotBytes",
          0,
          limits.terminalSnapshotBytes,
        );

        const styles = getComputedStyle(document.documentElement);

        const openLink = (event: MouseEvent, uri: string) => {
          if (!(event.ctrlKey || event.metaKey) || terminal.hasSelection()) {
            return;
          }

          if (/^https?:\/\//i.test(uri)) {
            window.open(
              deviceServiceLink(uri, this.options.target.deviceId)?.url ?? uri,
              "_blank",
              "noopener,noreferrer",
            );
          }
        };

        const hoverLink = (_event: MouseEvent, uri: string) => {
          const target = deviceServiceLink(uri, this.options.target.deviceId);

          this.options.host.title = i18n.t(($) => $.terminal.openLinkHint, {
            key: appModifier,
            url: target ? i18n.t(($) => $.devices.openDevicePort, { port: target.port }) : uri,
          });
        };

        const leaveLink = () => this.options.host.removeAttribute("title");
        let savedFontSize = 0;

        try {
          savedFontSize = Number(localStorage.getItem(fontSizeKey));
        } catch {
          // Font preferences are optional when browser storage is unavailable.
        }

        const terminal = new Terminal({
          ...terminalOptions(
            integer(frame.historyLines, "historyLines", 0, limits.terminalHistoryLines),
          ),
          cols: integer(frame.cols, "cols", 1, maxReceivedDimension),
          rows: integer(frame.rows, "rows", 1, maxReceivedDimension),
          fontFamily: "'Cascadia Code', 'DejaVu Sans Mono', monospace",
          fontSize: clampFontSize(savedFontSize || (isMobile() ? 12 : 13)),
          lineHeight: 1.2,
          cursorBlink: true,
          disableStdin: true,
          macOptionClickForcesSelection: true,
          theme: {
            background: styles.getPropertyValue("--terminal").trim(),
            foreground: styles.getPropertyValue("--terminal-foreground").trim(),
            cursor: "#a8c4ef",
            selectionBackground: "#52719588",
          },
          linkHandler: { activate: openLink, hover: hoverLink, leave: leaveLink },
        });

        this.terminal = terminal;

        const clipboard = terminal.parser.registerOscHandler(52, (body) => {
          // Snapshot and tail bytes replay old requests before the ordered ready frame.
          // Use ready, not acceptsInput: live output received before the stop still drains.
          if (!this.ready) {
            return true;
          }

          const separator = body.indexOf(";");
          const encoded = body.slice(separator + 1);

          if (separator === -1 || encoded === "?") {
            return true;
          }

          let request: ProgramCopyRequest;

          try {
            const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));

            request = {
              text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
            };
          } catch (error) {
            request = { error };
          }

          this.options.events.copyRequest?.(request);

          return true;
        });

        this.cleanups.push(() => clipboard.dispose());
        initializeTerminalUnicode(terminal);
        terminal.loadAddon(this.fitAddon);
        terminal.loadAddon(new WebLinksAddon(openLink, { hover: hoverLink, leave: leaveLink }));
        adaptTerminalProfile(terminal);

        forwardUserInput(terminal, (text) => {
          const value = this.auxiliary ? this.auxiliary.forward(text) : text;

          if (value !== undefined) {
            this.bytes(new TextEncoder().encode(value));
          }
        });

        const binary = terminal.onBinary((value) =>
          this.bytes(Uint8Array.from(value, (character) => character.charCodeAt(0))),
        );

        this.cleanups.push(() => binary.dispose());
        terminal.open(this.options.host);
        this.configureKeyboard({ mobile: isMobile() });
        this.cleanups.push(() => this.keyboard?.dispose());

        this.auxiliary = new AuxiliaryInput(terminal, (value) =>
          this.options.events.modifiers?.(value),
        );

        this.keyboardViewport = new KeyboardViewport(terminal, this.reportReading);

        const resize = terminal.onResize(() => {
          terminal.clearSelection();
          this.syncViewportAndInput();
        });

        this.cleanups.push(() => resize.dispose());

        const readingEvents = [
          terminal.onScroll(this.reportReading),
          terminal.onWriteParsed(this.reportReading),
          terminal.buffer.onBufferChange(this.reportReading),
        ];

        this.options.host.addEventListener("scroll", this.reportReading);

        this.cleanups.push(() =>
          this.options.host.removeEventListener("scroll", this.reportReading),
        );

        this.cleanups.push(() => readingEvents.forEach((event) => event.dispose()));

        const titleSubscription = terminal.onTitleChange((title) =>
          this.options.events.title?.(title),
        );

        this.cleanups.push(() => titleSubscription.dispose());
        if (frame.encoding === "gzip") {
          const stream = new DecompressionStream("gzip");

          this.replay = {
            writer: stream.writable.getWriter(),
            parsed: this.readReplay(terminal, stream.readable).catch((error: unknown) =>
              this.fail(error),
            ),
          };
        }

        this.options.events.opened?.(terminal);

        this.change({
          status: "connecting",
          historyLimited: !!frame.historyLimited,
        });

        break;
      }

      case "resize":
        {
          const cols = integer(frame.cols, "cols", 1, maxReceivedDimension);
          const rows = integer(frame.rows, "rows", 1, maxReceivedDimension);

          this.proposed = undefined;
          this.terminal?.resize(cols, rows);
        }

        break;
      case "ready":
        if (this.stopped) {
          return;
        }

        if (!this.terminal || this.snapshotRemaining) {
          throw new Error("Terminal restoration is incomplete");
        }

        this.connection.ready();
        this.change({ ...this.state, status: "ready" });
        break;
      case "ended":
        this.end({ exitCode: frame.exitCode === null ? null : Number(frame.exitCode) });
        break;
      case "error":
        this.fail(new ApiError(String(frame.code), String(frame.message), "failed", frame.details));
        break;
      case "input.error":
        // A rejected resize produces no size frame. Retry only on the next takeover.
        this.proposed = undefined;

        this.change({
          ...this.state,
          error: new ApiError(
            String(frame.code),
            String(frame.message),
            frame.outcome === "unknown" ? "unknown" : "failed",
            frame.details,
          ),
          notice: undefined,
        });

        break;
      default:
        throw new Error("Invalid terminal message");
    }
  }

  retainScreen() {
    if (!this.terminal) {
      return;
    }

    this.terminal.options.disableStdin = true;
    freezeMouse(this.terminal);
    this.keyboardViewport?.dispose();
    this.keyboardViewport = undefined;
    // A retained recovery screen may subsequently receive sessionMissing/end.
    if (!this.options.host.classList.contains("terminal-readonly")) {
      this.cleanups.push(retainReadonlyViewport(this.terminal));
    }

    // The read-only viewport may now scroll; show "Back to bottom" without waiting for a resize.
    this.reportReading();
  }

  private end(result: Pick<DisplayState, "exitCode" | "missing">) {
    this.retainScreen();
    this.change({ ...this.state, status: "ended", ...result, notice: undefined, error: undefined });
  }

  /** Keeps a disconnected display's last screen read-only once its session no longer exists. */
  sessionMissing() {
    if (this.disposed || this.state.status !== "error") {
      return;
    }

    this.end({ exitCode: null, missing: true });
  }

  private async readReplay(terminal: Terminal, stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    let remaining = limits.terminalReplayBytes;

    try {
      while (!this.disposed) {
        const { done, value } = await reader.read();

        if (done) {
          return;
        }

        remaining -= value.length;
        if (remaining < 0) {
          throw new Error("Expanded terminal replay exceeds the size limit");
        }

        await new Promise<void>((resolve) => terminal.write(value, resolve));
      }
    } finally {
      await reader.cancel();
    }
  }

  private async output(bytes: Uint8Array<ArrayBuffer>) {
    const terminal = this.terminal;

    if (this.disposed || this.state.status === "error") {
      return;
    }

    if (!terminal) {
      throw new Error("Missing terminal restoration boundary");
    }

    if (this.snapshotRemaining) {
      if (bytes.length > this.snapshotRemaining) {
        throw new Error("Terminal snapshot length mismatch");
      }

      this.snapshotRemaining -= bytes.length;
      if (this.replay) {
        await this.replay.writer.write(bytes);
        if (!this.snapshotRemaining) {
          await this.replay.writer.close();
          await this.replay.parsed;
          this.replay = undefined;
        }

        this.acknowledge(terminalOutputCost(bytes.length));

        return;
      }
    }

    // Keep write's synchronous throw in the queue catch, which waits for earlier parsed writes.
    let written!: () => void;

    const parsed = new Promise<void>((resolve) => {
      written = resolve;
    });

    terminal.write(bytes, written);

    this.parsed = parsed
      .then(() => this.acknowledge(terminalOutputCost(bytes.length)))
      .catch((error: unknown) => this.fail(error));
  }

  private acknowledge(credit: number) {
    this.consumed += credit;
    this.send({ type: "consumed", bytes: this.consumed });
  }

  private send(value: BrowserTerminalInput) {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      return;
    }

    const text = JSON.stringify(value);

    if (
      this.socket.bufferedAmount + new TextEncoder().encode(text).length >
      limits.terminalPendingBytes
    ) {
      throw new Error("Terminal send queue exceeds its limit");
    }

    this.socket.send(text);
  }

  private bytes(data: Uint8Array) {
    const socket = this.syncViewportAndInput();

    if (!socket || data.length === 0) {
      return;
    }

    this.keyboardViewport?.followInput();
    if (
      data.length > limits.dataChunkBytes ||
      socket.bufferedAmount + data.length > limits.terminalPendingBytes
    ) {
      this.change({ ...this.state, notice: "inputLimit", error: undefined });

      return;
    }

    // xterm forwards pointer motion and wheel reports synchronously.
    const passive = this.passivePointer && this.passivePointer.eventPhase !== Event.NONE;

    if (!passive) {
      this.requestFit();
    }

    socket.send(data);
    if (!passive) {
      this.options.events.input?.();
    }
  }

  key(key: string, modifiers?: Modifiers) {
    this.auxiliary?.key(key, modifiers);
  }

  toggleModifier(key: keyof Modifiers) {
    this.auxiliary?.toggle(key);
  }

  releaseModifiers() {
    this.auxiliary?.release();
  }

  changeFontSize(delta: number) {
    if (!this.terminal) {
      return;
    }

    const size = clampFontSize((this.terminal.options.fontSize ?? 13) + delta);

    this.terminal.options.fontSize = size;
    try {
      localStorage.setItem(fontSizeKey, String(size));
    } catch {
      // The current terminal still uses the selected size.
    }

    this.takeOver();
  }

  paste(text: string) {
    if (!this.acceptsInput || this.terminal?.options.disableStdin || !this.meta) {
      return;
    }

    this.releaseModifiers();
    const encoder = new TextEncoder();

    if (
      encoder.encode(normalizePaste(text)).length > this.meta.terminalInputBytes ||
      encoder.encode(JSON.stringify({ type: "paste", text })).length > limits.controlMessageBytes
    ) {
      this.change({ ...this.state, notice: "pasteLimit", error: undefined });

      return;
    }

    try {
      if (!text || !this.syncViewportAndInput()) {
        return;
      }

      this.requestFit();
      this.send({ type: "paste", text });
      this.options.events.input?.();
      this.keyboardViewport?.followInput();
      this.terminal?.scrollToBottom();
    } catch (error) {
      this.change({ ...this.state, error, notice: undefined });
    }
  }

  private onPaste = (event: ClipboardEvent) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    this.paste(event.clipboardData?.getData("text/plain") ?? "");
  };

  focus() {
    this.terminal?.focus();
  }

  activateKeyboard(): void {
    if (this.takeOver()) {
      this.scrollToBottom();
    }

    this.keyboard?.activate();
  }

  takeOver() {
    if (!this.syncViewportAndInput()) {
      return false;
    }

    return this.requestFit();
  }

  private requestFit(): boolean {
    const size = this.effective;

    if (!size || !this.terminal) {
      return false;
    }

    const { cols, rows } = size;

    // A drag can return to the displayed size before the previous request is reflected.
    const target: ITerminalDimensions = this.proposed ?? this.terminal;

    if (target.cols !== cols || target.rows !== rows) {
      try {
        this.send({ type: "resize", cols, rows });
        this.proposed = { cols, rows };
      } catch (error) {
        this.fail(error);
      }
    }

    return this.terminal.cols !== cols || this.terminal.rows !== rows;
  }

  private onPress = (event: MouseEvent) => {
    if (!this.acceptsInput || !this.terminal) {
      return;
    }

    const tracking = this.terminal.modes.mouseTrackingMode !== "none";
    const primary = event.button === 0;
    // The desktop context menu already stops right presses in React capture.
    // On narrow screens xterm can report all three buttons to the program.
    const reported = tracking && (event.button === 1 || event.button === 2);

    if (!primary && !reported) {
      return;
    }

    this.suppressedButton = undefined;

    // xterm reserves Shift (Option on macOS) for local text selection.
    const forceSelection = navigator.platform?.startsWith("Mac") ? event.altKey : event.shiftKey;
    if (forceSelection) {
      return;
    }

    const reading = tracking && this.isReading();
    const resizing = this.takeOver();

    if (!resizing && !reading) {
      return;
    }

    this.suppressedButton = event.button;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (reading || resizing) {
      this.scrollToBottom();
    }

    this.focus();
  };

  private onRelease = (event: MouseEvent) => {
    if (event.button === this.suppressedButton) {
      this.suppressedButton = undefined;
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };

  private onPassivePointer = (event: MouseEvent) => {
    this.passivePointer = event;
    if (this.suppressedButton !== undefined && event.buttons !== 0) {
      event.stopImmediatePropagation();
    }
  };

  configureKeyboard({ mobile }: { mobile: boolean }): void {
    this.keyboard?.dispose();
    if (this.terminal) {
      this.keyboard = terminalKeyboard(this.terminal, mobile);
    }
  }

  private isReading() {
    const buffer = this.terminal?.buffer.active;

    return (
      !!buffer &&
      ((buffer.type === "normal" && buffer.viewportY < buffer.baseY) ||
        this.keyboardViewport?.isReading() ||
        (this.options.host.classList.contains("terminal-readonly") &&
          this.options.host.scrollTop + this.options.host.clientHeight <
            this.options.host.scrollHeight - 1))
    );
  }

  private reportReading = () => {
    this.options.events.reading?.(this.isReading());
  };

  scrollToBottom() {
    this.keyboardViewport?.followInput(true);
    this.terminal?.scrollToBottom();
    if (this.options.host.classList.contains("terminal-readonly")) {
      this.options.host.scrollTop = this.options.host.scrollHeight;
    }

    this.reportReading();
  }

  followLayout(layout: TerminalLayoutFit): () => void {
    this.layoutFit = layout;
    this.syncViewportAndInput();
    const unwatch: () => void = layout.watch(this);

    return () => {
      this.layoutFit = undefined;
      this.effective = undefined;
      unwatch();
    };
  }

  private layoutChanged({ width, height }: DOMRect): boolean {
    const before: MeasuredViewport | undefined = this.effective;

    if (!before) {
      return false;
    }

    if (width !== before.width) {
      return true;
    }

    if (!isMobile() || this.layoutFit?.pending) {
      return height !== before.height;
    }

    return false;
  }

  private updateMeasuredViewport(
    terminal: Terminal,
    bounds: DOMRect,
    { cols, rows }: ITerminalDimensions,
  ): void {
    const { width, height } = bounds;
    const before: MeasuredViewport | undefined = this.effective;
    const font: number = terminal.options.fontSize!;
    const keyboard: boolean = isKeyboardOpen();

    if (keyboard) {
      if (!before) {
        rows = terminal.rows;
      } else if (Math.abs(before.width - width) < 1 && before.font === font) {
        cols = before.cols;
        rows = before.rows;
      }
    }

    // xterm rounds its cell dimensions against the current grid, even in an unchanged pane.
    if (this.layoutFit && this.layoutChanged(bounds)) {
      this.layoutFit.schedule();
    }

    this.effective = {
      cols: Math.min(limits.terminalMaxCols, cols),
      rows: Math.min(limits.terminalMaxRows, rows),
      width,
      height,
      font,
    };

    this.keyboardViewport?.update(keyboard);
  }

  syncViewportAndInput() {
    this.reportReading();
    const socket = this.socket;

    if (!this.acceptsInput || !this.terminal || socket?.readyState !== WebSocket.OPEN) {
      return;
    }

    const bounds = this.options.host.getBoundingClientRect();

    if (!bounds.width || !bounds.height) {
      return;
    }

    const size: ITerminalDimensions | undefined = this.fitAddon.proposeDimensions();

    if (!size) {
      return;
    }

    this.updateMeasuredViewport(this.terminal, bounds, size);
    this.terminal.options.disableStdin = false;

    return socket;
  }

  private viewportChanged = () => {
    this.syncViewportAndInput();
  };

  private fail(error: unknown): void {
    if (this.disposed) {
      return;
    }

    this.stopped = true;
    if (this.terminal) {
      this.terminal.options.disableStdin = true;
    }

    this.connection.dispose();

    this.change({
      ...this.state,
      status: "error",
      error,
      notice: undefined,
    });
  }

  dispose(): void {
    this.disposed = true;
    this.observer.disconnect();
    window.removeEventListener("kiteline:viewport", this.viewportChanged);
    this.keyboardViewport?.dispose();
    this.auxiliary?.dispose();
    this.connection.dispose();
    const { host } = this.options;

    host.removeEventListener("paste", this.onPaste, true);
    host.removeEventListener("mousedown", this.onPress, true);
    host.removeEventListener("mouseup", this.onRelease, true);
    host.removeEventListener("mousemove", this.onPassivePointer, true);
    host.removeEventListener("wheel", this.onPassivePointer, true);
    for (const cleanup of this.cleanups) {
      cleanup();
    }

    this.terminal?.dispose();
    this.options.host.replaceChildren();
  }
}
