import { Check, Copy, NotebookPen, ChevronDown, ChevronUp } from "lucide-react";
import { useRef, useState, useSyncExternalStore, type ReactElement, type ReactNode } from "react";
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
  titleControls,
  compose,
  footer,
}: {
  draft: TextDraft;
  titleControls?: HTMLDivElement;
  compose?: ComposeDraft;
  footer?: { inline: boolean; controls: ReactNode };
}): ReactElement {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { text, storageError } = useSyncExternalStore(draft.subscribe, draft.snapshot);
  const [position, setPosition] = useState(0);
  const title = t(($) => $.git.reviewDraft);
  const popup = useRef<HTMLDivElement>(null);
  const inline: boolean = open && footer?.inline === true;
  const titleButtonHidden: boolean = !!titleControls && !text;

  function focusTargetAfterClear(): HTMLElement | undefined {
    const active: Element | null = document.activeElement;

    if (active && active !== document.body && !popup.current?.contains(active)) {
      return;
    }

    // Base UI chooses the first tabbable control when the target is a container.
    return titleControls;
  }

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
      className={inline ? "min-h-6 py-0 text-xs" : undefined}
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
      className={`shrink-0 px-2 py-1 text-xs text-muted-foreground ${inline ? "border-t border-border" : ""}`}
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
          {inline && (
            <>
              {handoff}
              {editor}
            </>
          )}
          <div className="hide-on-keyboard flex shrink-0 flex-wrap items-center gap-x-1 bg-muted px-1 text-xs can-hover:gap-x-0.5 shadow-[inset_0_1px_var(--color-border)] [&>button]:h-11 [&>button]:min-h-0 can-hover:[&>button]:h-7">
            {footer.controls}
            {storageError && <DraftSaveWarning />}
            {inline && (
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
        <IconButton
          label={compose ? t(($) => $.git.reviewInCompose) : title}
          hidden={titleButtonHidden}
          onClick={show}
        >
          <span className="relative">
            <NotebookPen />
            {titleControls && (
              <span className="absolute -top-0.5 -right-1 size-1.5 rounded-full bg-primary ring-2 ring-background" />
            )}
          </span>
        </IconButton>
      )}
      {open && !inline && (
        <Dialog open onOpenChange={setOpen}>
          <DialogContent
            portalClassName={footer ? "review-surface" : undefined}
            ref={popup}
            finalFocus={titleButtonHidden ? focusTargetAfterClear : undefined}
          >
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
