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
import { appModifier } from "../lib/app-modifier";
import { cn } from "../lib/utils";
import type { ComposeDraft, ComposeDrafts } from "./compose-drafts";
import { type Uploads } from "../files/uploads";

export function isComposeShortcut(event: KeyboardEvent | React.KeyboardEvent): boolean {
  return event.key === "Enter" && event.shiftKey && (event.ctrlKey || event.metaKey);
}

const Host = createContext<{ drafts: ComposeDrafts; uploads: Uploads } | undefined>(undefined);

export function ComposeProvider({
  drafts,
  uploads,
  children,
}: {
  drafts: ComposeDrafts;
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

export function useComposeDrafts(): ComposeDrafts {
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
  onSend?(enter: boolean): Promise<boolean>;
  editor: RefObject<HTMLTextAreaElement | null>;
  onClose(): void;
}): ReactNode {
  const { t } = useTranslation();
  const { draft, text, sending, error } = useComposeDraft(deviceId, workspaceId, sessionId);
  const panel = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLInputElement>(null);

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

  async function send(enter: boolean) {
    if (!onSend) {
      return;
    }

    const delivered = await onSend(enter);

    // Keep later edits open; a closed panel must not close a later instance either.
    if (delivered && panel.current && !draft.snapshot().text) {
      onClose();
    }
  }

  return (
    <div
      ref={panel}
      className={cn(
        "absolute z-20 flex flex-col bg-background text-foreground",
        mobile ? "inset-0" : "inset-x-2 bottom-2 mx-auto max-w-[960px] rounded-md border shadow-lg",
      )}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) {
          return;
        }

        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.shiftKey) {
          event.preventDefault();
          void send(true);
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
        <div className="min-w-0 flex-1">{attachmentNotice}</div>
        <Button
          variant="ghost"
          className="min-h-7 px-2.5 py-1"
          title={t(($) => $.terminal.composeInsertHint)}
          disabled={!text || sending || !onSend}
          onClick={() => void send(false)}
        >
          {t(($) => $.terminal.composeInsert)}
        </Button>
        <Button
          className="min-h-7 px-2.5 py-1"
          title={t(($) => $.terminal.composeSendHint, { key: `${appModifier}+Enter` })}
          disabled={!text || sending || !onSend}
          onClick={() => void send(true)}
        >
          {t(($) => $.terminal.composeSend)}
        </Button>
        <IconButton label={t(($) => $.terminal.composeClose)} onClick={onClose}>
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
