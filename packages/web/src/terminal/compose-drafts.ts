import type { InputPosition } from "@kiteline/shared/protocol";
import { ApiError, rpc } from "../lib/api";
import type { WorkspaceTarget } from "../lib/navigation";
import { TextDraft, type TextDraftState, type SaveText } from "../lib/text-draft";

export interface ComposeTarget extends WorkspaceTarget {
  sessionId: string;
}

interface DraftState extends TextDraftState {
  sending: boolean;
  open: boolean;
  error?: unknown;
  input?: InputPosition;
  checking?: boolean;
  insertBlocked?: "unavailable" | "newInput" | "multiline";
}

export type ComposeAction = "send" | "insert" | "insertMobile";

export function quoteTerminalSelection(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
}

export class ComposeDraft extends TextDraft<DraftState> {
  readonly editor: { current: HTMLTextAreaElement | null } = { current: null };
  selection: [number, number];
  private viewVisible: () => boolean = () => false;

  constructor(
    readonly target: ComposeTarget,
    initial: TextDraftState,
    save: SaveText,
  ) {
    super({ ...initial, sending: false, open: false }, save);
    this.selection = [initial.text.length, initial.text.length];
  }

  setOpen(open: boolean): void {
    this.publish({ ...this.state, open });
  }

  observeView(visible: () => boolean): () => void {
    this.viewVisible = visible;

    return () => {
      this.viewVisible = () => false;
    };
  }

  isComposeVisible(): boolean {
    return this.state.open && this.viewVisible();
  }

  override setText(text: string, selection: [number, number] = [text.length, text.length]): void {
    this.selection = selection;

    if (this.state.insertBlocked === "multiline") {
      this.state = { ...this.state, insertBlocked: undefined };
    }

    super.setText(text);
  }

  insertReview(review: string, position: number): void {
    const { text } = this.state;
    const caret = position + review.length;

    this.setText(text.slice(0, position) + review + text.slice(position), [caret, caret]);
  }

  async checkInput(): Promise<void> {
    if (this.state.checking) {
      return;
    }

    const { deviceId, workspaceId, sessionId } = this.target;
    const reviewing = this.state.insertBlocked === "newInput";

    this.publish({ ...this.state, checking: true, input: undefined });

    try {
      const screen = await rpc(deviceId, "sessions.snapshot", { workspaceId, sessionId });

      if (screen.reason === "full") {
        this.publish({
          ...this.state,
          checking: false,
          input: screen.input,
          insertBlocked: undefined,
          error: undefined,
        });

        return;
      }
    } catch (error) {
      this.publish({ ...this.state, error });
    }

    this.publish({
      ...this.state,
      checking: false,
      insertBlocked: reviewing ? "newInput" : "unavailable",
    });
  }

  async send(action: ComposeAction): Promise<boolean> {
    const { text, sending, input, insertBlocked } = this.state;
    const mobile = action === "insertMobile";

    if (!text || sending) {
      return false;
    }

    if (mobile && (!input || insertBlocked === "newInput")) {
      return false;
    }

    const requireBracketed = mobile && /[\r\n]/.test(text);

    this.publish({ ...this.state, sending: true, error: undefined, insertBlocked: undefined });
    try {
      const { deviceId, workspaceId, sessionId } = this.target;

      await rpc(deviceId, "sessions.send", {
        workspaceId,
        sessionId,
        ifInput: mobile ? input : undefined,
        input: {
          type: "paste",
          text,
          enter: action === "send",
          requireBracketed: requireBracketed || undefined,
        },
      });

      if (this.state.text.startsWith(text)) {
        const [start, end] = this.selection;

        this.setText(this.state.text.slice(text.length), [
          Math.max(0, start - text.length),
          Math.max(0, end - text.length),
        ]);
      }

      const keepEditing = this.state.text || this.state.storageError;

      this.publish({ ...this.state, sending: false, input: keepEditing ? input : undefined });

      return true;
    } catch (error) {
      let reason: DraftState["insertBlocked"];

      if (mobile && error instanceof ApiError && error.outcome === "failed") {
        if (error.code === "conflict") {
          reason = "newInput";
        } else if (requireBracketed && error.code === "unsupported") {
          reason = "multiline";
        }
      }

      this.publish({
        ...this.state,
        sending: false,
        insertBlocked: reason,
        error: reason ? undefined : error,
      });

      return false;
    }
  }
}
