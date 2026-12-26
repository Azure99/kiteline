import type { WorkspaceTarget } from "../lib/navigation";
import { TextDraft, type TextDraftState } from "../lib/text-draft";
import { ComposeDraft, type ComposeTarget } from "../terminal/compose-drafts";

interface DraftTarget extends WorkspaceTarget {
  sessionId?: string;
  repoId?: string;
}

interface SavedDraft extends DraftTarget {
  text: string;
}

export const composeDraftsKey = "kiteline.composeDrafts";

export class TabDrafts {
  private drafts = new Map<string, ComposeDraft>();
  private texts = new Map<string, TextDraft>();
  private saved = new Map<string, SavedDraft>();
  private storageBlocked = false;

  constructor() {
    try {
      const entries: SavedDraft[] = JSON.parse(sessionStorage.getItem(composeDraftsKey) ?? "[]");

      for (const entry of entries) {
        this.saved.set(this.key(entry), entry);
      }
    } catch {
      // Leave unread drafts alone and report any edits as unsaved.
      this.saved.clear();
      this.storageBlocked = true;
    }
  }

  private key({ deviceId, workspaceId, sessionId, repoId }: DraftTarget): string {
    return JSON.stringify([deviceId, workspaceId, sessionId, repoId]);
  }

  private initialState(key: string): TextDraftState {
    return {
      text: this.saved.get(key)?.text ?? "",
      storageError: this.storageBlocked || undefined,
    };
  }

  private save(key: string, entry: SavedDraft): boolean {
    if (this.storageBlocked) {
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
        sessionStorage.setItem(composeDraftsKey, JSON.stringify([...next.values()]));
      } else {
        sessionStorage.removeItem(composeDraftsKey);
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
      this.initialState(key),
      (text) => this.drafts.get(key) === draft && this.save(key, { ...target, text }),
    );

    this.drafts.set(key, draft);

    return draft;
  }

  review({ deviceId, workspaceId }: WorkspaceTarget): TextDraft {
    return this.plainText({ deviceId, workspaceId });
  }

  commitMessage({
    deviceId,
    workspaceId,
    repoId,
  }: WorkspaceTarget & { repoId: string }): TextDraft {
    return this.plainText({ deviceId, workspaceId, repoId });
  }

  private plainText(target: DraftTarget): TextDraft {
    const key = this.key(target);
    const existing = this.texts.get(key);

    if (existing) {
      return existing;
    }

    const draft: TextDraft = new TextDraft(
      this.initialState(key),
      (text) => this.texts.get(key) === draft && this.save(key, { ...target, text }),
    );

    this.texts.set(key, draft);

    return draft;
  }

  hasUnsavedText(): boolean {
    return [...this.drafts, ...this.texts].some(([key, draft]) => {
      const { text, storageError } = draft.snapshot();

      return storageError && (text || this.saved.has(key));
    });
  }

  hasDrafts(): boolean {
    return this.storageBlocked || this.saved.size > 0 || this.hasUnsavedText();
  }

  clear(): boolean {
    this.drafts.clear();
    this.texts.clear();
    this.saved.clear();

    try {
      sessionStorage.removeItem(composeDraftsKey);
      this.storageBlocked = false;

      return true;
    } catch {
      this.storageBlocked = true;

      return false;
    }
  }
}
