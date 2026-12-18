import { browserConnection, type BrowserConnection } from "../lib/browser-connection";
import { TerminalReconnection } from "./reconnection";
import type { Terminal } from "@xterm/xterm";
import { ApiError } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { releasedModifiers, type Modifiers } from "./auxiliary-input";
import {
  TerminalDisplay,
  type DisplayState,
  type ProgramCopyRequest,
  type TerminalTarget,
} from "./display";

interface ProgramCopy {
  request: ProgramCopyRequest;
  failure?: { error: unknown };
}

export interface TerminalScreenSnapshot {
  terminal?: Terminal;
  title: string;
  reading: boolean;
  modifiers: Modifiers;
  state: DisplayState;
  inputAvailable: boolean;
  programCopy?: ProgramCopy;
}

export interface RetainedTerminalScreen {
  name: string;
  screens: TerminalScreens;
}

interface Screen {
  host: HTMLDivElement;
  display: TerminalDisplay;
  title: string;
  reading: boolean;
  modifiers: Modifiers;
  suspended: boolean;
  programCopy?: ProgramCopy;
}

export class TerminalScreens {
  private current?: Screen;
  private visible = false;
  private recovery: TerminalReconnection;
  private candidate?: Screen;
  // Recovery feedback may belong to a failed candidate while the current screen stays readable.
  private feedback: DisplayState = { status: "connecting" };

  constructor(
    private host: HTMLElement,
    private target: TerminalTarget,
    private changed: (snapshot: TerminalScreenSnapshot) => void,
    private connection: BrowserConnection = browserConnection,
  ) {
    this.recovery = new TerminalReconnection(connection, {
      deviceId: target.deviceId,
      state: () => this.feedback,
      visible: () => this.visible,
      restore: (history) => this.restore(history),
      disconnect: () => {
        this.current?.display.disconnect();
        this.candidate?.display.disconnect();
      },
    });

    this.current = this.createScreen("retained", "current");
    this.publish();
  }

  attach(host: HTMLElement, changed: (snapshot: TerminalScreenSnapshot) => void): void {
    this.host = host;
    this.changed = changed;
    if (this.current) {
      host.append(this.current.host);
    }

    if (this.candidate) {
      host.append(this.candidate.host);
    }

    if (this.feedback.status !== "ended") {
      this.feedback =
        this.connection.snapshot().status === "connected"
          ? { status: "connecting" }
          : { status: "error", notice: "connectionLost" };
    }

    this.publish();
    this.recovery.reopen();
  }

  detach(): void {
    this.visible = false;
    this.changed = () => {};

    const candidate = this.candidate;

    this.candidate = undefined;
    if (candidate) {
      this.disposeScreen(candidate);
    }

    this.host = document.createElement("div");
    if (!this.current) {
      return;
    }

    this.host.append(this.current.host);
    this.current.suspended = true;
    void this.current.display.disconnectAndRetainScreen();

    this.feedback =
      this.current.display.state.status === "ended"
        ? this.current.display.state
        : { status: "connecting" };
  }

  context({ visible }: { visible: boolean }): void {
    this.visible = visible;
    this.recovery.restoreWhenReady();
  }

  get display() {
    return this.current?.display;
  }

  get inputDisplay() {
    const screen = this.current;

    return screen && !screen.suspended && screen.display.acceptsInput ? screen.display : undefined;
  }

  inputDisplayFor(terminal: Terminal | undefined) {
    const display = this.inputDisplay;

    return display?.terminal === terminal ? display : undefined;
  }

  get connecting(): boolean {
    return (
      !!this.candidate ||
      (!this.current?.suspended && this.current?.display.state.status === "connecting")
    );
  }

  clearProgramCopy(request: ProgramCopyRequest) {
    const screen = this.current;

    if (screen?.programCopy?.request !== request) {
      return;
    }

    screen.programCopy = undefined;
    this.publish();
  }

  async copyProgramText(request: ProgramCopyRequest) {
    if (this.current?.programCopy?.request !== request || !("text" in request)) {
      return;
    }

    try {
      await copyText(request.text);
      this.clearProgramCopy(request);
    } catch (error) {
      const screen = this.current;

      if (screen?.programCopy?.request !== request) {
        return;
      }

      screen.programCopy = { request, failure: { error } };
      this.publish();
    }
  }

  restore(history: "retained" | "screen"): void {
    if (this.connecting) {
      return;
    }

    this.feedback = { status: "connecting" };
    const previous = this.current;

    if (previous && !previous.display.terminal) {
      this.disposeScreen(previous);
      this.current = this.createScreen(history, "current");
    } else {
      if (previous && !previous.suspended) {
        previous.suspended = true;
        previous.display.retainScreen();
      }

      this.candidate = this.createScreen(history, "candidate");
    }

    this.publish();
  }

  private publish() {
    this.changed({
      terminal: this.current?.display.terminal,
      title: this.current?.title ?? "",
      reading: this.current?.reading ?? false,
      modifiers: this.current?.modifiers ?? releasedModifiers,
      state: this.feedback,
      inputAvailable: !!this.inputDisplay,
      programCopy: this.current?.programCopy,
    });
  }

  private stateChanged(screen: Screen, state: DisplayState): void {
    if (screen === this.candidate) {
      if (state.status === "ready") {
        this.promote(screen, state);
      } else if (state.status === "error" || state.status === "ended") {
        this.reject(screen, state);
      }
    } else if (screen === this.current && (!screen.suspended || state.status === "ended")) {
      this.feedback = state;
      this.recovery.probeAfterError();
      this.publish();
    }
  }

  private promote(screen: Screen, state: DisplayState): void {
    const previous = this.current;

    this.candidate = undefined;
    this.current = screen;
    screen.host.style.visibility = "";
    this.feedback = state;
    this.publish();
    const restoreFocus = this.visible && previous?.host.contains(document.activeElement);

    if (restoreFocus) {
      screen.display.focus();
    }

    if (previous) {
      this.disposeScreen(previous);
    }
  }

  private reject(screen: Screen, state: DisplayState): void {
    this.candidate = undefined;
    this.disposeScreen(screen);
    if (state.error instanceof ApiError && state.error.code === "not_found") {
      this.current?.display.sessionMissing();
      this.feedback = { status: "ended", missing: true };
    } else {
      this.feedback = state;
    }

    this.recovery.probeAfterError();
    this.publish();
  }

  private createScreen(history: "retained" | "screen", role: "current" | "candidate"): Screen {
    const host = document.createElement("div");

    host.className = "terminal-canvas absolute inset-0";
    if (role === "candidate") {
      host.style.visibility = "hidden";
    }

    this.host.append(host);

    const publishIfCurrent = () => {
      if (screen === this.current) {
        this.publish();
      }
    };

    const screen: Screen = {
      host,
      title: "",
      reading: false,
      modifiers: releasedModifiers,
      suspended: false,
      display: new TerminalDisplay({
        host,
        target: this.target,
        history,
        events: {
          state: (state) => this.stateChanged(screen, state),
          inputChanged: publishIfCurrent,
          opened: publishIfCurrent,
          title: (title) => {
            if (screen.title === title) {
              return;
            }

            screen.title = title;
            if (screen === this.current) {
              this.publish();
            }
          },
          reading: (reading) => {
            if (screen.reading === reading) {
              return;
            }

            screen.reading = reading;
            if (screen === this.current) {
              this.publish();
            }
          },
          modifiers: (modifiers) => {
            screen.modifiers = modifiers;
            if (screen === this.current) {
              this.publish();
            }
          },
          copyRequest: (request) => {
            if (screen !== this.current || screen.suspended) {
              return;
            }

            screen.programCopy = { request };
            this.publish();
          },
        },
      }),
    };

    return screen;
  }

  private disposeScreen(screen: Screen) {
    screen.display.dispose();
    screen.host.remove();
  }

  dispose(): void {
    this.recovery.dispose();
    const { current, candidate } = this;

    this.current = undefined;
    this.candidate = undefined;
    if (candidate) {
      this.disposeScreen(candidate);
    }

    if (current) {
      this.disposeScreen(current);
    }
  }
}
