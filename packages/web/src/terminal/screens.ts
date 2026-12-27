import type { Session } from "@kiteline/shared/protocol";
import { browserConnection, type BrowserConnection } from "../lib/browser-connection";
import { TerminalReconnection } from "./reconnection";
import type { Terminal } from "@xterm/xterm";
import { ApiError } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { releasedModifiers, type Modifiers } from "./auxiliary-input";
import { readEndResult, type EndResultCheck } from "./end-result";
import {
  TerminalDisplay,
  type DisplayState,
  type ProgramCopyRequest,
  type TerminalTarget,
} from "./display";

export type SessionAvailability = Session["webStatus"] | "missing" | "ended";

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
  endResult?: EndResultCheck;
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

interface TerminalScreenOptions {
  changed(snapshot: TerminalScreenSnapshot): void;
  connection?: BrowserConnection;
}

export class TerminalScreens {
  private changed: TerminalScreenOptions["changed"];
  private readonly connection: BrowserConnection;
  private current?: Screen;
  private visible = false;
  private availability?: SessionAvailability;
  private onInput?: () => void;
  private recovery: TerminalReconnection;
  private candidate?: Screen;
  private endResult?: EndResultCheck;
  // Recovery feedback may belong to a failed candidate while the current screen stays readable.
  private feedback: DisplayState = { status: "connecting" };

  constructor(
    private host: HTMLElement,
    private target: TerminalTarget,
    { changed, connection = browserConnection }: TerminalScreenOptions,
  ) {
    this.changed = changed;
    this.connection = connection;

    this.recovery = new TerminalReconnection(connection, {
      deviceId: target.deviceId,
      state: () => this.feedback,
      visible: () => this.visible && !this.endResult,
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

    if (this.endResult) {
      if (this.feedback.status === "connecting") {
        // A retry cancelled by detach could not act on an exit reported while connecting.
        // Let the new context check its roster against the restored error.
        this.availability = undefined;
        this.feedback = { status: "error", notice: "connectionLost" };
      }
    } else if (this.feedback.status !== "ended") {
      this.feedback =
        this.connection.snapshot().status === "connected"
          ? { status: "connecting" }
          : { status: "error", notice: "connectionLost" };
    }

    this.publish();
    if (!this.endResult) {
      this.recovery.reopen();
    }
  }

  detach(): void {
    this.visible = false;
    this.onInput = undefined;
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
  }

  context({
    visible,
    availability,
    onInput,
  }: {
    visible: boolean;
    availability?: SessionAvailability;
    onInput?: () => void;
  }): void {
    this.onInput = onInput;
    this.visible = visible;
    const previous: SessionAvailability | undefined = this.availability;

    this.availability = availability;
    // The session list can announce recovery before a stale attachment fails.
    if (availability === "available" && previous === "unavailable") {
      this.recovery.recordingRestored();
    }

    if (this.feedback.status === "error" && this.shouldCheckExit(previous)) {
      void this.checkEndResult();
    }

    this.recovery.restoreWhenReady();
  }

  private get sessionMissingOrEnded(): boolean {
    return this.availability === "missing" || this.availability === "ended";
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
    if (
      this.connecting ||
      this.endResult?.reason === "checking" ||
      this.endResult?.reason === "ended"
    ) {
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

  private shouldCheckExit(previous: SessionAvailability | undefined): boolean {
    if (!this.sessionMissingOrEnded || this.availability === previous) {
      return false;
    }

    const result = this.endResult;

    return !result || result.reason === "active" || result.reason === "failed";
  }

  private async checkEndResult(): Promise<void> {
    const screen: Screen | undefined = this.current;
    const availability: SessionAvailability | undefined = this.availability;

    if (!screen || this.endResult?.reason === "checking") {
      return;
    }

    screen.display.retainScreen();
    this.endResult = { reason: "checking" };
    this.publish();
    const result: EndResultCheck = await readEndResult(this.target);

    if (screen !== this.current || this.endResult?.reason !== "checking") {
      return;
    }

    this.endResult = result;
    if (result.reason === "ended") {
      if (result.snapshot?.screen.length) {
        this.disposeScreens();
      }

      this.feedback = { status: "ended", exitCode: result.exitCode };
    } else if (this.shouldCheckExit(availability)) {
      // The roster changed while an inconclusive check was in flight.
      await this.checkEndResult();

      return;
    }

    this.publish();
  }

  private publish(): void {
    this.changed({
      terminal: this.current?.display.terminal,
      title: this.current?.title ?? "",
      reading: this.current?.reading ?? false,
      modifiers: this.current?.modifiers ?? releasedModifiers,
      state: this.feedback,
      endResult: this.feedback.status === "connecting" ? undefined : this.endResult,
      inputAvailable: !!this.inputDisplay,
      programCopy: this.current?.programCopy,
    });
  }

  private stateChanged(screen: Screen, state: DisplayState): void {
    if (screen !== this.current && screen !== this.candidate) {
      return;
    }

    if (screen.suspended && state.status !== "ended") {
      return;
    }

    if (screen === this.candidate && state.status === "connecting") {
      return;
    }

    this.feedback = state;
    if (state.status === "ready" || state.status === "ended") {
      this.endResult = undefined;
      if (screen === this.candidate) {
        this.promote(screen);

        return;
      }
    }

    if (state.status === "error") {
      if (screen === this.candidate) {
        this.candidate = undefined;
        this.disposeScreen(screen);
      }

      const notFound: boolean = state.error instanceof ApiError && state.error.code === "not_found";

      // Retrying an inconclusive lookup always tries the original attachment first.
      if (notFound || this.sessionMissingOrEnded || this.endResult) {
        void this.checkEndResult();

        return;
      }
    }

    this.recovery.probeAfterError();
    this.publish();
  }

  private promote(screen: Screen): void {
    const previous = this.current;

    this.candidate = undefined;
    this.current = screen;
    screen.host.style.visibility = "";
    this.publish();
    const restoreFocus = this.visible && previous?.host.contains(document.activeElement);

    if (restoreFocus) {
      screen.display.focus();
    }

    if (previous) {
      this.disposeScreen(previous);
    }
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
          input: (onSent = this.onInput) => {
            if (screen === this.current && this.visible) {
              onSent?.();
            }
          },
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

  private disposeScreens(): void {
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

  dispose(): void {
    this.recovery.dispose();
    this.disposeScreens();
  }
}
