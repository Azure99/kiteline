import { reportKey } from "@kiteline/shared/protocol";

interface TerminalTarget {
  deviceId: string;
  workspaceId: string;
  sessionId: string;
}

export type PaneOperation = "select" | "preserve-selection";

export function paneOperation(event: {
  type: string;
  isTrusted: boolean;
}): PaneOperation | undefined {
  if (!event.isTrusted) {
    return;
  }

  if (event.type === "wheel") {
    return "preserve-selection";
  }

  if (event.type === "pointerdown" || event.type === "keydown") {
    return "select";
  }
}

// App keeps this ledger across workspace changes and reauthentication, until the page hides.
export class TerminalActivations {
  private readonly sent = new Map<string, Set<string>>();
  private visible?: () => void;

  watchVisible(activate: () => void): () => void {
    this.visible = activate;

    return () => {
      if (this.visible === activate) {
        this.visible = undefined;
      }
    };
  }

  confirmVisible(): void {
    this.visible?.();
  }

  // Explicit entries always send. Operations send once per notice and once per visible period
  // without a notice.
  claim(target: TerminalTarget, noticeId: string | undefined, operation: boolean) {
    const key = reportKey(target);
    const notices = this.sent.get(key);

    if (operation && notices && (noticeId === undefined || notices.has(noticeId))) {
      return false;
    }

    const marks = notices ?? new Set<string>();

    if (noticeId !== undefined) {
      marks.add(noticeId);
    }

    this.sent.set(key, marks);

    return true;
  }

  retry(target: TerminalTarget): void {
    this.sent.delete(reportKey(target));
  }

  hide() {
    this.sent.clear();
  }
}
