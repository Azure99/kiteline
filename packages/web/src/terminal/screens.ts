import type { Session } from "@kiteline/shared/protocol";
import { browserConnection, type BrowserConnection } from "../lib/browser-connection";
import { TerminalReconnection } from "./reconnection";
import type { Terminal } from "@xterm/xterm";
import { ApiError } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { releasedModifiers, type Modifiers } from "./auxiliary-input";
import { readEndResult, type CreatedSessionChecks, type EndResultCheck } from "./use-sessions";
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
  recordFirstAttachmentAndCheckEnd: CreatedSessionChecks["recordFirstAttachmentAndCheckEnd"];
  connection?: BrowserConnection;
}

export class TerminalScreens {
  private changed: TerminalScreenOptions["changed"];
  private readonly recordFirstAttachmentAndCheckEnd: TerminalScreenOptions["recordFirstAttachmentAndCheckEnd"];
  private readonly connection: BrowserConnection;
  private current?: Screen;
  private visible = false;
  private attached = false;
  private recording?: Session["webStatus"];
  private onInput?: () => void;
  private recovery: TerminalReconnection;
  private candidate?: Screen;
  private endResult?: EndResultCheck;
  // Recovery feedback may belong to a failed candidate while the current screen stays readable.
  private feedback: DisplayState = { status: "connecting" };

  constructor(
    private host: HTMLElement,
    private target: TerminalTarget,
    {
      changed,
      recordFirstAttachmentAndCheckEnd,
      connection = browserConnection,
    }: TerminalScreenOptions,
  ) {
    this.changed = changed;
    this.recordFirstAttachmentAndCheckEnd = recordFirstAttachmentAndCheckEnd;
    this.connection = connection;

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

    if (this.endResult) {
      // Detach discards a pending retry. A completed retry still owns its feedback.
      if (this.feedback.status === "connecting" && this.current) {
        this.feedback = this.current.display.state;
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
    recording,
    onInput,
  }: {
    visible: boolean;
    recording?: Session["webStatus"];
    onInput?: () => void;
  }): void {
    this.onInput = onInput;
    this.visible = visible;
    // The session list can announce recovery before a stale attachment fails.
    if (recording === "available" && this.recording === "unavailable") {
      this.recovery.recordingRestored();
    }

    this.recording = recording;
    this.recovery.restoreWhenReady();
  }

  private recordingInterrupted(): boolean {
    const { error } = this.feedback;

    return error instanceof ApiError && error.code === "recording_unavailable";
  }

  sessionMissing(): void {
    if (this.attached || this.recordingInterrupted()) {
      if (!this.endResult) {
        void this.checkEndResult();
      }

      return;
    }

    this.current?.display.sessionMissing();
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

    this.endResult = undefined;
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

  private readonly checkEndResult = async (): Promise<void> => {
    const screen: Screen | undefined = this.current;

    if (!screen || screen.display.state.status === "ready") {
      return;
    }

    this.endResult = { reason: "checking" };
    this.publish();
    const result: EndResultCheck = await readEndResult(this.target);

    if (screen !== this.current || this.endResult?.reason !== "checking") {
      return;
    }

    this.endResult = result;
    if (result.reason === "ended") {
      // The saved result replaces the live display, including any retry still opening.
      this.disposeScreens();
      this.feedback = { status: "ended", exitCode: result.exitCode };
    }

    this.publish();
  };

  private publish() {
    // A retry can report an actual exit before ready, even while its first failure is being checked.
    const confirmedEnd: boolean = this.feedback.status === "ended" && !this.feedback.missing;
    const showCheck: boolean = !confirmedEnd || this.endResult?.reason === "ended";

    this.changed({
      terminal: this.current?.display.terminal,
      title: this.current?.title ?? "",
      reading: this.current?.reading ?? false,
      modifiers: this.current?.modifiers ?? releasedModifiers,
      state: this.feedback,
      endResult: showCheck ? this.endResult : undefined,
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

    // A retry can already be in progress when the create reply identifies the first failure.
    if (state.status === "ready") {
      this.attached = true;
      this.endResult = undefined;
    }

    this.feedback = state;
    // A retry can finish the first attachment. Record not_found before reject ends the old screen.
    this.recordFirstAttachmentAndCheckEnd(this.target.sessionId, state, this.checkEndResult);

    if (screen === this.candidate) {
      if (state.status === "ready") {
        this.promote(screen);

        return;
      }

      this.reject(screen, state);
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

  private reject(screen: Screen, state: DisplayState): void {
    this.candidate = undefined;
    this.disposeScreen(screen);
    if (state.error instanceof ApiError && state.error.code === "not_found") {
      this.sessionMissing();
      if (!this.endResult) {
        this.feedback = { status: "ended", missing: true };
      }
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
