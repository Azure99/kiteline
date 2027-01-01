import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import { Paperclip, X } from "lucide-react";
import { Button } from "../components/ui/button";
import { IconButton } from "../components/icon-button";
import { ErrorNotice } from "../components/error-notice";
import { useRevisionGuard } from "../lib/activation";
import { appModifier } from "../lib/app-modifier";
import { cn } from "../lib/utils";
import { CopyDraft, DraftSaveWarning, ReviewDraft } from "../workspace/review-draft";
import type { ComposeAction, ComposeDraft } from "./compose-drafts";
import type { TabDrafts } from "../workspace/tab-drafts";
import { type Uploads } from "../files/uploads";

export function isComposeShortcut(event: KeyboardEvent | React.KeyboardEvent): boolean {
  return event.key === "Enter" && event.shiftKey && (event.ctrlKey || event.metaKey);
}

const Host = createContext<{ drafts: TabDrafts; uploads: Uploads } | undefined>(undefined);

export function ComposeProvider({
  drafts,
  uploads,
  children,
}: {
  drafts: TabDrafts;
  uploads: Uploads;
  children: ReactNode;
}): ReactNode {
  return <Host.Provider value={{ drafts, uploads }}>{children}</Host.Provider>;
}

export function useComposeDraft(
  deviceId: string,
  workspaceId: string,
  sessionId: string,
): ReturnType<ComposeDraft["snapshot"]> & { draft: ComposeDraft; uploads: Uploads } {
  const host = useContext(Host)!;
  const draft = host.drafts.get({ deviceId, workspaceId, sessionId });
  const state = useSyncExternalStore(draft.subscribe, draft.snapshot);

  return { draft, ...state, uploads: host.uploads };
}

export function useComposeDrafts(): TabDrafts {
  return useContext(Host)!.drafts;
}

export function ComposePanel({
  deviceId,
  workspaceId,
  sessionId,
  sessionName,
  onFiles,
  attachmentNotice,
  mobile,
  onSend,
  editor,
  onClose,
}: {
  deviceId: string;
  workspaceId: string;
  sessionId: string;
  sessionName: string;
  onFiles(files: File[]): void;
  attachmentNotice?: ReactNode;
  mobile: boolean;
  onSend?(action: ComposeAction): Promise<boolean>;
  editor: RefObject<HTMLTextAreaElement | null>;
  onClose(reason: "dismissed" | "inserted" | "inactive"): void;
}): ReactNode {
  const { t } = useTranslation();

  const { draft, text, sending, error, storageError, input, insertBlocked, checking } =
    useComposeDraft(deviceId, workspaceId, sessionId);

  const review = useComposeDrafts().review({ deviceId, workspaceId });
  const needsReview = mobile && (insertBlocked === "newInput" || insertBlocked === "unavailable");
  const reading = mobile && !input && !needsReview;
  const canSend: boolean = !!text && !sending && !!onSend && !reading;

  // Disabling a focused native button can move focus outside the panel before the receipt returns.
  const actionTabIndex: number = canSend || sending ? 0 : -1;

  // Key the button by its paste rules so a held Space cannot outlive a layout change.
  const insertAction: ComposeAction = mobile ? "insertMobile" : "insert";

  // A press can start before the draft is ready or before the previous send completes.
  const actionGuard: ReturnType<typeof useRevisionGuard> = useRevisionGuard(
    canSend ? text : undefined,
  );

  const panel = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    if (mobile && !draft.snapshot().input && !draft.snapshot().insertBlocked) {
      void draft.checkInput();
    }
  }, [mobile, draft]);

  async function close(): Promise<void> {
    if (needsReview) {
      if (draft.snapshot().checking) {
        return;
      }

      // Sample while the editor still covers the terminal, never after the user has looked.
      await draft.checkInput();
    }

    if (panel.current) {
      onClose("dismissed");
    }
  }

  useLayoutEffect(() => {
    const element = editor.current;

    if (!element || mobile) {
      return;
    }

    // The panel grows over the terminal without changing its grid size.
    element.style.height = "auto";
    const limit = (panel.current?.parentElement?.clientHeight ?? 600) * 0.5;

    element.style.height = `${Math.min(element.scrollHeight + 2, limit)}px`;
  }, [text, mobile, editor]);

  useLayoutEffect(() => {
    const element = editor.current;

    if (!element || element.value !== draft.snapshot().text) {
      return;
    }

    const [start, end] = draft.selection;

    if (element.selectionStart !== start || element.selectionEnd !== end) {
      element.setSelectionRange(start, end);
    }
  }, [draft, editor, text]);

  async function send(action: ComposeAction): Promise<void> {
    if (!onSend) {
      return;
    }

    const delivered = await onSend(action);

    // Keep later edits open; a closed panel must not close a later instance either.
    if (delivered && panel.current && !draft.snapshot().text && !draft.snapshot().storageError) {
      // A late receipt must not return keyboard input to a terminal the user left.
      onClose(panel.current.contains(document.activeElement) ? "inserted" : "inactive");
    }
  }

  return (
    <div
      ref={panel}
      data-terminal-composer=""
      className={cn(
        "absolute z-20 flex flex-col bg-background text-foreground",
        mobile ? "inset-0" : "inset-x-2 bottom-2 mx-auto max-w-[960px] rounded-md border shadow-lg",
      )}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) {
          return;
        }

        if (event.target instanceof Node && !event.currentTarget.contains(event.target)) {
          return;
        }

        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          void close();
        } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.shiftKey) {
          event.preventDefault();
          event.stopPropagation();
          if (!mobile) {
            void send("send");
          }
        }
      }}
    >
      <textarea
        ref={editor}
        aria-label={t(($) => $.terminal.composeLabel, { name: sessionName })}
        className={cn(
          "min-h-0 w-full resize-none bg-transparent px-3 py-2 font-mono text-[13px] leading-5 outline-none max-desk:text-base",
          mobile && "flex-1",
        )}
        rows={3}
        readOnly={reading}
        spellCheck={false}
        value={text}
        onChange={(event) =>
          draft.setText(event.target.value, [
            event.target.selectionStart,
            event.target.selectionEnd,
          ])
        }
        onSelect={(event) => {
          draft.selection = [event.currentTarget.selectionStart, event.currentTarget.selectionEnd];
        }}
      />
      {storageError && <DraftSaveWarning />}
      {mobile && insertBlocked && (
        <div role="alert" className="px-3 text-sm text-destructive">
          {t(($) => $.terminal[insertBlocked])}
        </div>
      )}
      {mobile && checking && (
        <p role="status" className="px-3 text-xs">
          {t(($) => $.common.reading)}
        </p>
      )}
      {!!error && (
        <div role="alert" className="max-h-24 overflow-auto px-3 text-xs text-destructive">
          <ErrorNotice error={error} />
        </div>
      )}
      <div className="flex shrink-0 items-center gap-1 border-t px-1 py-1">
        <IconButton
          label={t(($) => $.terminal.composeAttach)}
          onClick={() => picker.current?.click()}
        >
          <Paperclip />
        </IconButton>
        <CopyDraft text={text} />
        {!reading && <ReviewDraft draft={review} compose={draft} />}
        <div className="min-w-0 flex-1">{attachmentNotice}</div>
        {needsReview ? (
          <Button {...actionGuard} disabled={checking} onClick={() => void close()}>
            {t(($) => $.terminal.reviewInput)}
          </Button>
        ) : (
          <Button
            key={insertAction}
            variant={mobile ? "default" : "ghost"}
            {...actionGuard}
            focusableWhenDisabled
            tabIndex={actionTabIndex}
            className="min-h-7 px-2.5 py-1"
            title={t(($) => $.terminal.composeInsertHint)}
            disabled={!canSend}
            onClick={() => void send(insertAction)}
          >
            {t(($) => $.terminal.composeInsert)}
          </Button>
        )}
        {!mobile && (
          <Button
            {...actionGuard}
            focusableWhenDisabled
            tabIndex={actionTabIndex}
            className="min-h-7 px-2.5 py-1"
            title={t(($) => $.terminal.composeSendHint, { key: `${appModifier}+Enter` })}
            disabled={!canSend}
            onClick={() => void send("send")}
          >
            {t(($) => $.terminal.composeSend)}
          </Button>
        )}
        <IconButton label={t(($) => $.terminal.composeClose)} onClick={() => void close()}>
          <X />
        </IconButton>
      </div>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          onFiles(Array.from(event.target.files ?? []));
          event.target.value = "";
        }}
      />
    </div>
  );
}
