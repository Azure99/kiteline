export interface TextDraftState {
  text: string;
  storageError?: boolean;
}

export type SaveText = (text: string) => boolean;

export class TextDraft<State extends TextDraftState = TextDraftState> {
  private listeners = new Set<() => void>();

  constructor(
    protected state: State,
    private save?: SaveText,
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
    this.publish({ ...this.state, text, storageError: this.save?.(text) === false });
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
