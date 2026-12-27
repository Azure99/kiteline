import { useTranslation } from "react-i18next";
import { useEffect, useState } from "react";
import { ErrorNotice } from "../components/error-notice";
import { Circle, Copy, X } from "lucide-react";
import { Button } from "../components/ui/button";
import { IconButton } from "../components/icon-button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { draftProblem, isDirty, useDrafts, type Draft, type DraftStore } from "./drafts";
import { draftLabel } from "./draft-label";
import { SaveDraftDialog } from "./save-draft-dialog";
import { showDraft, syncDraftPath } from "./navigation";
import { completeDraftClose, requestCloseDraft } from "./close-draft";
import { useRoute } from "../lib/navigation";
import { useCopyFeedback } from "../lib/use-copy-feedback";

export function OpenFiles({
  store,
  open,
  onOpenChange,
}: {
  store: DraftStore;
  open: boolean;
  onOpenChange(open: boolean): void;
}) {
  const { t } = useTranslation();
  const [naming, setNaming] = useState<Draft>();
  const { copied, error: copyError, copy, reset } = useCopyFeedback();

  useEffect(() => {
    if (!open) {
      reset();
    }
  }, [open, reset]);

  const drafts = useDrafts(store);
  const closing = drafts.find((item) => item.id === store.closing);
  const closingProblem = closing && draftProblem(closing);
  const route = useRoute();

  const selected = drafts.find(
    (draft) =>
      draft.deviceId === route.deviceId &&
      draft.workspaceId === route.workspaceId &&
      draft.id === route.query.draft,
  );

  const selectedPath = selected?.path;

  useEffect(() => {
    if (selected) {
      syncDraftPath(selected);
    }
  }, [selected, selectedPath, route.query.file]);

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t(($) => $.files.openCount, { count: drafts.length })}</DialogTitle>
          </DialogHeader>
          {!!copyError && (
            <div role="alert" className="px-4 text-sm text-destructive">
              <ErrorNotice error={copyError.error} />
            </div>
          )}
          <div className="scroll-area overflow-auto p-2">
            {drafts.map((draft) => (
              <div key={draft.id} className="flex items-center">
                <Button
                  variant="ghost"
                  className="min-w-0 flex-1 justify-start"
                  onClick={() => {
                    onOpenChange(false);
                    showDraft(draft);
                  }}
                >
                  <span
                    className="min-w-0 flex-1 text-left"
                    title={`${draft.deviceName} / ${draft.workspaceName} / ${draftLabel(draft)}`}
                  >
                    <span className="flex min-w-0 items-baseline gap-2">
                      <span className="min-w-0 flex-1 truncate">
                        {draftLabel(draft).split("/").at(-1)}
                      </span>
                      {draft.path.includes("/") && (
                        <span className="max-w-1/2 truncate text-xs text-muted-foreground">
                          {draft.path.slice(0, draft.path.lastIndexOf("/"))}
                        </span>
                      )}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {draft.deviceName} / {draft.workspaceName}
                    </span>
                  </span>
                  {isDirty(draft) && (
                    <Circle
                      size={7}
                      fill="currentColor"
                      className="shrink-0"
                      aria-label={t(($) => $.files.unsaved)}
                    />
                  )}
                </Button>
                <span role="status" className="shrink-0 text-xs text-muted-foreground">
                  {copied === draft.id ? t(($) => $.common.copied) : ""}
                </span>
                <IconButton
                  label={t(($) => $.files.copyText)}
                  disabled={!draft.state}
                  onClick={() => void copy(draft.state!.doc.toString(), draft.id)}
                >
                  <Copy size={13} />
                </IconButton>
                <IconButton
                  label={t(($) => $.common.closeNamed, { name: draftLabel(draft) })}
                  onClick={() => requestCloseDraft(store, draft)}
                >
                  <X />
                </IconButton>
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!closing}
        onOpenChange={(open) => {
          if (!open) {
            store.setClosing();
          }
        }}
      >
        {closing && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t(($) => $.files.saveChanges)}</DialogTitle>
            </DialogHeader>
            <div className="space-y-3 overflow-auto p-4 text-sm">
              <p className="break-all">{draftLabel(closing)}</p>
              {!!closingProblem && (
                <div role="alert" className="text-destructive">
                  <ErrorNotice error={closingProblem} context="save" />
                </div>
              )}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => store.setClosing()}>
                {t(($) => $.common.cancel)}
              </Button>
              <Button variant="outline" onClick={() => completeDraftClose(store, closing)}>
                {t(($) => $.files.discardChanges)}
              </Button>
              <Button
                disabled={!store.canSave(closing)}
                onClick={() => {
                  if (!closing.path) {
                    setNaming(closing);

                    return;
                  }

                  void store.save(closing).then((result) => {
                    if (
                      result.kind === "saved" &&
                      store.closing === closing.id &&
                      !isDirty(closing)
                    ) {
                      completeDraftClose(store, closing);
                    }
                  });
                }}
              >
                {t(($) => $.files.saveClose)}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
      {naming && (
        <SaveDraftDialog
          store={store}
          draft={naming}
          onClose={() => setNaming(undefined)}
          onSaved={() => {
            setNaming(undefined);
            if (store.closing === naming.id && !isDirty(naming)) {
              completeDraftClose(store, naming);
            }
          }}
        />
      )}
    </>
  );
}
