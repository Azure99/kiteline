import { Check, Copy, NotebookPen, ChevronDown, ChevronUp } from "lucide-react";
import { useState, useSyncExternalStore, type ReactElement, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ErrorNotice } from "../components/error-notice";
import { IconButton } from "../components/icon-button";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { useCopyFeedback } from "../lib/use-copy-feedback";
import type { ComposeDraft } from "../terminal/compose-drafts";
import type { TextDraft } from "../lib/text-draft";

export const reviewFeedbackDuration = 2200;

export function CopyDraft({ text }: { text: string }): ReactElement {
  const { t } = useTranslation();
  const { copy, copied, error, pending } = useCopyFeedback();
  const done = !!text && text === copied;

  return (
    <>
      <IconButton
        label={done ? t(($) => $.common.copied) : t(($) => $.common.copy)}
        disabled={!text || pending}
        onClick={() => void copy(text)}
      >
        {done ? <Check /> : <Copy />}
      </IconButton>
      {error?.id === text && <ErrorNotice error={error.error} />}
    </>
  );
}

export function DraftSaveWarning(): ReactElement {
  const { t } = useTranslation();

  return (
    <p role="alert" className="px-3 py-1 text-xs text-destructive">
      {t(($) => $.terminal.draftNotSaved)}
    </p>
  );
}

export function ReviewDraft({
  draft,
  compose,
  footer,
}: {
  draft: TextDraft;
  compose?: ComposeDraft;
  footer?: { inline: boolean; controls: ReactNode };
}): ReactElement {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { text, storageError } = useSyncExternalStore(draft.subscribe, draft.snapshot);
  const [position, setPosition] = useState(0);
  const title = t(($) => $.git.reviewDraft);

  function show(): void {
    const editor = compose?.editor.current;

    if (editor) {
      setPosition(
        editor.selectionDirection === "backward" ? editor.selectionStart : editor.selectionEnd,
      );
    }

    setOpen(true);
  }

  const clearButton = (
    <Button
      variant="ghost"
      className={footer?.inline ? "min-h-6 py-0 text-xs" : undefined}
      disabled={!text}
      onClick={() => {
        if (window.confirm(t(($) => $.git.clearReviewConfirm))) {
          draft.setText("");
        }
      }}
    >
      {t(($) => $.git.clearReview)}
    </Button>
  );

  const handoff: ReactElement = (
    <p
      className={`shrink-0 px-2 py-1 text-xs text-muted-foreground ${footer?.inline ? "border-t border-border" : ""}`}
    >
      {t(($) => $.git.reviewHandoff, {
        compose: t(($) => $.terminal.compose),
        take: t(($) => $.git.takeReview),
        insert: t(($) => $.terminal.composeInsert),
      })}
    </p>
  );

  const editor = (
    <textarea
      aria-label={title}
      className="min-h-20 max-h-[40%] w-full border border-border p-2 font-mono text-xs outline-offset-[-2px] max-desk:text-base"
      rows={10}
      value={text}
      onChange={(event) => draft.setText(event.target.value)}
    />
  );

  return (
    <>
      {footer ? (
        <>
          {open && footer.inline && (
            <>
              {handoff}
              {editor}
            </>
          )}
          <div className="hide-on-keyboard flex h-11 shrink-0 items-center gap-1 bg-muted px-1 text-xs shadow-[inset_0_1px_var(--color-border)] can-hover:h-7 [&>button]:max-h-full [&>button]:min-h-0">
            {footer.controls}
            {storageError && <DraftSaveWarning />}
            {open && footer.inline && (
              <>
                <CopyDraft text={text} />
                {clearButton}
              </>
            )}
            <button
              type="button"
              className="flex h-full min-w-11 shrink-0 items-center gap-1 rounded px-1 hover:bg-background"
              aria-expanded={open}
              onClick={() => setOpen(!open)}
            >
              {title}
              {text && <span className="size-1.5 rounded-full bg-primary" />}
              {open ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
            </button>
          </div>
        </>
      ) : (
        <IconButton label={compose ? t(($) => $.git.reviewInCompose) : title} onClick={show}>
          <NotebookPen />
        </IconButton>
      )}
      {open && !footer?.inline && (
        <Dialog open onOpenChange={setOpen}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{title}</DialogTitle>
            </DialogHeader>
            <div className="flex min-h-0 flex-col gap-2 overflow-auto p-3">
              {handoff}
              {editor}
              {storageError && <DraftSaveWarning />}
              {compose && <InsertPosition draft={compose} position={position} />}
            </div>
            <DialogFooter>
              <CopyDraft text={text} />
              {clearButton}
              {compose && (
                <Button
                  disabled={!text}
                  onClick={() => {
                    compose.insertReview(text, position);
                    setOpen(false);
                    compose.editor.current?.focus();
                  }}
                >
                  {t(($) => $.git.takeReview)}
                </Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

function InsertPosition({
  draft,
  position,
}: {
  draft: ComposeDraft;
  position: number;
}): ReactElement {
  const { t } = useTranslation();
  const { text } = useSyncExternalStore(draft.subscribe, draft.snapshot);

  return (
    <>
      <p className="text-sm">{t(($) => $.git.reviewDestination)}</p>
      <pre className="max-h-28 min-h-14 overflow-auto rounded border p-2 text-sm whitespace-pre-wrap break-all">
        {text.slice(0, position)}
        <mark ref={(marker) => marker?.scrollIntoView({ block: "nearest" })}>
          {t(($) => $.git.reviewHere)}
        </mark>
        {text.slice(position)}
      </pre>
    </>
  );
}
