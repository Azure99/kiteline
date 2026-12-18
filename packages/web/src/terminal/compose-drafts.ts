import { rpc } from "../lib/api";

interface ComposeTarget {
  deviceId: string;
  workspaceId: string;
  sessionId: string;
}

interface DraftState {
  text: string;
  sending: boolean;
  open: boolean;
  error?: unknown;
}

interface SavedDraft extends ComposeTarget {
  text: string;
}

export const composeDraftsKey = "kiteline.composeDrafts";

type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function quoteTerminalSelection(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
}

export class ComposeDraft {
  private state: DraftState;
  private listeners = new Set<() => void>();
  readonly editor: { current: HTMLTextAreaElement | null } = { current: null };
  selection: [number, number];
  private viewVisible: () => boolean = () => false;

  constructor(
    readonly target: ComposeTarget,
    text: string,
    private save: () => void,
  ) {
    this.state = { text, sending: false, open: false };
    this.selection = [text.length, text.length];
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);

    return () => void this.listeners.delete(listener);
  };

  snapshot = (): DraftState => this.state;

  private publish(state: DraftState): void {
    this.state = state;
    for (const listener of this.listeners) {
      listener();
    }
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

  setText(text: string, selection = this.selection): void {
    this.selection = selection;
    this.publish({ ...this.state, text });
    this.save();
  }

  append(text: string): void {
    const existing = this.state.text;
    let separator = "";

    if (existing && !existing.endsWith("\n\n")) {
      separator = existing.endsWith("\n") ? "\n" : "\n\n";
    }

    const updated = existing + separator + text;

    this.setText(updated, [updated.length, updated.length]);
  }

  async send(enter: boolean): Promise<boolean> {
    const text = this.state.text;

    if (!text || this.state.sending) {
      return false;
    }

    this.publish({ ...this.state, sending: true, error: undefined });
    try {
      const { deviceId, workspaceId, sessionId } = this.target;

      await rpc(deviceId, "sessions.send", {
        workspaceId,
        sessionId,
        input: { type: "paste", text, enter },
      });

      if (this.state.text.startsWith(text)) {
        const selection: [number, number] = [
          Math.max(0, this.selection[0] - text.length),
          Math.max(0, this.selection[1] - text.length),
        ];

        this.setText(this.state.text.slice(text.length), selection);
      }

      this.publish({ ...this.state, sending: false });

      return true;
    } catch (error) {
      this.publish({ ...this.state, sending: false, error });

      return false;
    }
  }
}

export class ComposeDrafts {
  private drafts = new Map<string, ComposeDraft>();
  private storage?: DraftStorage;

  constructor(storage?: DraftStorage) {
    try {
      this.storage = storage ?? sessionStorage;
      const saved: SavedDraft[] = JSON.parse(this.storage.getItem(composeDraftsKey) ?? "[]");

      for (const { text, ...target } of saved) {
        this.create(target, text);
      }
    } catch {
      // Storage availability must not prevent editing drafts in this page.
    }
  }

  private key(target: ComposeTarget): string {
    return JSON.stringify([target.deviceId, target.workspaceId, target.sessionId]);
  }

  private create(target: ComposeTarget, text = ""): ComposeDraft {
    const draft = new ComposeDraft(target, text, () => this.save());

    this.drafts.set(this.key(target), draft);

    return draft;
  }

  private save(): void {
    try {
      const entries = [...this.drafts.values()]
        .filter((draft) => draft.snapshot().text)
        .map((draft) => ({ ...draft.target, text: draft.snapshot().text }));

      if (entries.length) {
        this.storage?.setItem(composeDraftsKey, JSON.stringify(entries));
      } else {
        this.storage?.removeItem(composeDraftsKey);
      }
    } catch {
      // The in-memory drafts remain usable when session storage is unavailable.
    }
  }

  get(target: ComposeTarget): ComposeDraft {
    return this.drafts.get(this.key(target)) ?? this.create(target);
  }

  clear(): void {
    this.drafts.clear();
    this.save();
  }
}
