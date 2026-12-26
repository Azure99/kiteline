import type { InputPosition } from "@kiteline/shared/protocol";
import { ApiError, rpc } from "../lib/api";
import type { WorkspaceTarget } from "../lib/navigation";

interface ComposeTarget extends WorkspaceTarget {
  sessionId: string;
}

interface DraftText {
  text: string;
  storageError?: boolean;
}

interface DraftState extends DraftText {
  sending: boolean;
  open: boolean;
  error?: unknown;
  input?: InputPosition;
  checking?: boolean;
  insertBlocked?: "unavailable" | "newInput" | "multiline";
}

interface SavedDraft extends WorkspaceTarget {
  sessionId?: string;
  text: string;
}

export const composeDraftsKey = "kiteline.composeDrafts";

type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

type SaveText = (text: string) => boolean;

export type ComposeAction = "send" | "insert" | "insertMobile";

export function quoteTerminalSelection(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
}

export class TextDraft<State extends DraftText = DraftText> {
  private listeners = new Set<() => void>();

  constructor(
    protected state: State,
    private save: SaveText,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);

    return () => void this.listeners.delete(listener);
  };

  snapshot = (): State => this.state;

  protected publish(state: State): void {
    this.state = state;
    for (const listener of this.listeners) {
      listener();
    }
  }

  setText(text: string): void {
    this.publish({ ...this.state, text, storageError: !this.save(text) });
  }

  append(text: string): void {
    const existing = this.state.text;
    let separator = "";

    if (existing && !existing.endsWith("\n\n")) {
      separator = existing.endsWith("\n") ? "\n" : "\n\n";
    }

    this.setText(existing + separator + text);
  }
}

export class ComposeDraft extends TextDraft<DraftState> {
  readonly editor: { current: HTMLTextAreaElement | null } = { current: null };
  selection: [number, number];
  private viewVisible: () => boolean = () => false;

  constructor(
    readonly target: ComposeTarget,
    text: string,
    save: SaveText,
  ) {
    super({ text, sending: false, open: false }, save);
    this.selection = [text.length, text.length];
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

export class ComposeDrafts {
  private drafts = new Map<string, ComposeDraft>();
  private reviews = new Map<string, TextDraft>();
  private saved = new Map<string, SavedDraft>();
  private storage?: DraftStorage;

  constructor(storage?: DraftStorage) {
    try {
      this.storage = storage ?? sessionStorage;
      const entries: SavedDraft[] = JSON.parse(this.storage.getItem(composeDraftsKey) ?? "[]");

      for (const entry of entries) {
        this.saved.set(this.key(entry), entry);
      }
    } catch {
      // Leave unread drafts alone and report any edits as unsaved.
      this.storage = undefined;
    }
  }

  private key({
    deviceId,
    workspaceId,
    sessionId,
  }: WorkspaceTarget & { sessionId?: string }): string {
    return JSON.stringify([deviceId, workspaceId, sessionId]);
  }

  private save(key: string, entry: SavedDraft): boolean {
    if (!this.storage) {
      return false;
    }

    // A large unsaved draft must not stop another draft from being saved or removed.
    const next = new Map(this.saved);

    if (entry.text) {
      next.set(key, entry);
    } else {
      next.delete(key);
    }

    try {
      if (next.size) {
        this.storage.setItem(composeDraftsKey, JSON.stringify([...next.values()]));
      } else {
        this.storage.removeItem(composeDraftsKey);
      }

      this.saved = next;

      return true;
    } catch {
      return false;
    }
  }

  get({ deviceId, workspaceId, sessionId }: ComposeTarget): ComposeDraft {
    const target = { deviceId, workspaceId, sessionId };
    const key = this.key(target);
    const existing = this.drafts.get(key);

    if (existing) {
      return existing;
    }

    const draft: ComposeDraft = new ComposeDraft(
      target,
      this.saved.get(key)?.text ?? "",
      (text) => this.drafts.get(key) === draft && this.save(key, { ...target, text }),
    );

    this.drafts.set(key, draft);

    return draft;
  }

  review({ deviceId, workspaceId }: WorkspaceTarget): TextDraft {
    const target = { deviceId, workspaceId };
    const key = this.key(target);
    const existing = this.reviews.get(key);

    if (existing) {
      return existing;
    }

    const draft: TextDraft = new TextDraft(
      { text: this.saved.get(key)?.text ?? "" },
      (text) => this.reviews.get(key) === draft && this.save(key, { ...target, text }),
    );

    this.reviews.set(key, draft);

    return draft;
  }

  hasUnsavedText(): boolean {
    return [...this.drafts.values(), ...this.reviews.values()].some(
      (draft) => draft.snapshot().storageError,
    );
  }

  hasDrafts(): boolean {
    return this.saved.size > 0 || this.hasUnsavedText();
  }

  clear(): boolean {
    this.drafts.clear();
    this.reviews.clear();
    this.saved.clear();

    if (!this.storage) {
      return false;
    }

    try {
      this.storage.removeItem(composeDraftsKey);

      return true;
    } catch {
      return false;
    }
  }
}
