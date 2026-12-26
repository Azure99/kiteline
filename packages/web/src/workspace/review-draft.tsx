import { Check, Copy, NotebookPen } from "lucide-react";
import { useState, useSyncExternalStore, type ReactElement } from "react";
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
  label,
}: {
  draft: TextDraft;
  compose?: ComposeDraft;
  label?: string;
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

  return (
    <>
      {label ? (
        <Button variant="outline" onClick={show}>
          {label}
        </Button>
      ) : (
        <IconButton label={compose ? t(($) => $.git.reviewInCompose) : title} onClick={show}>
          <NotebookPen />
        </IconButton>
      )}
      {open && (
        <Dialog open onOpenChange={setOpen}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{title}</DialogTitle>
            </DialogHeader>
            <div className="flex min-h-0 flex-col gap-2 overflow-auto p-3">
              <textarea
                aria-label={title}
                className="min-h-24 w-full resize-y rounded border border-input p-2 font-mono text-sm max-desk:text-base"
                rows={10}
                value={text}
                onChange={(event) => draft.setText(event.target.value)}
              />
              {storageError && <DraftSaveWarning />}
              {compose && <InsertPosition draft={compose} position={position} />}
            </div>
            <DialogFooter>
              <CopyDraft text={text} />
              <Button
                variant="outline"
                disabled={!text}
                onClick={() => {
                  if (window.confirm(t(($) => $.git.clearReviewConfirm))) {
                    draft.setText("");
                  }
                }}
              >
                {t(($) => $.git.clearReview)}
              </Button>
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
