import { useCallback, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { ErrorNotice } from "../components/error-notice";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { ApiError } from "../lib/api";
import type { DiskText } from "./content";
import { DiskReader } from "./disk-reader";
import { isDirty, requiresSaveConfirmation, type Draft, type DraftStore } from "./drafts";

interface DiskDialog {
  disk?: DiskText;
  showDiskText: boolean;
  error?: unknown;
}

export function useDraftDiskCheck({
  store,
  draft,
  unavailable,
  active = true,
  loading = false,
  onSaveAs,
}: {
  store: DraftStore;
  draft: Draft;
  unavailable?: string;
  active?: boolean;
  loading?: boolean;
  onSaveAs?: () => void;
}): {
  save(): Promise<void>;
  check(intent?: "inspect" | "resolve-conflict"): Promise<void>;
  available: boolean;
  disabled: boolean;
  dialog: ReactElement;
} {
  const { t } = useTranslation();
  const [dialog, setDialog] = useState<DiskDialog>();
  const inspection = useRef<AbortController | undefined>(undefined);
  const generation = useRef(0);

  const viewChanges = useRef<HTMLButtonElement>(null);

  const close = useCallback(() => {
    generation.current++;
    inspection.current?.abort();
    setDialog(undefined);
  }, []);

  useLayoutEffect(() => close, [close, draft.sourceVersion]);

  const busy = draft.operation?.kind;
  const available = !!(draft.path || draft.unknownSave);
  const disabled = loading || !!busy || !!unavailable || !available;

  useLayoutEffect(
    () => () => inspection.current?.abort(),
    [active, draft.path, draft.sourceVersion],
  );

  async function check(intent: "inspect" | "resolve-conflict" = "inspect"): Promise<void> {
    if (disabled || draft.operation) {
      return;
    }

    const resolvingConflict = intent === "resolve-conflict";
    const confirmsWrite = resolvingConflict || requiresSaveConfirmation(draft);
    const requestGeneration = ++generation.current;
    const previous = dialog;
    const showDiskText = previous?.showDiskText ?? !resolvingConflict;

    const request = new AbortController();

    if (!confirmsWrite) {
      inspection.current = request;
    }

    const result = confirmsWrite
      ? await store.check(draft, resolvingConflict ? { ...draft } : draft.unknownSave)
      : await store.inspect(draft, request);

    if (inspection.current === request) {
      inspection.current = undefined;
    }

    if (requestGeneration !== generation.current || !store.has(draft)) {
      return;
    }

    switch (result.kind) {
      case "ignored":
        setDialog(previous);

        return;
      case "read": {
        const changed = result.disk.meta.revision !== draft.revision;

        if (resolvingConflict || result.unconfirmedSave || changed) {
          setDialog({ disk: result.disk, showDiskText });
        } else {
          close();
        }

        return;
      }

      case "failed":
        setDialog({ showDiskText, error: result.error });
    }
  }

  async function save() {
    const requestGeneration = generation.current;
    const result = await store.save(draft);

    if (requestGeneration !== generation.current || !store.has(draft)) {
      return;
    }

    if (result.kind === "saved") {
      close();
    } else if (result.kind === "conflict") {
      await check("resolve-conflict");
    }
  }

  async function overwrite() {
    if (!dialog?.disk) {
      return;
    }

    const disk = dialog.disk;
    const requestGeneration = generation.current;

    const result = await store.save(draft, {
      kind: "overwrite",
      path: disk.target.path,
      revision: disk.meta.revision!,
    });

    if (requestGeneration !== generation.current || !store.has(draft)) {
      return;
    }

    if (result.kind === "saved") {
      close();
    } else if (result.kind === "conflict" || result.kind === "failed") {
      setDialog({ showDiskText: dialog.showDiskText, error: result.error });
    }
  }

  function loadDisk() {
    if (!dialog?.disk) {
      return;
    }

    if (isDirty(draft) && !window.confirm(t(($) => $.files.discardLoad))) {
      return;
    }

    try {
      store.replaceSource(draft, dialog.disk);
      close();
    } catch (error) {
      setDialog({ ...dialog, error });
    }
  }

  return {
    save,
    check,
    available,
    disabled,
    dialog: (
      <Dialog
        open={!!dialog}
        onOpenChange={(open) => {
          if (!open) {
            close();
          }
        }}
      >
        {dialog && (
          <DialogContent
            initialFocus={viewChanges}
            className={
              dialog.showDiskText
                ? "h-[min(calc(var(--viewport-height)*0.85),760px)] max-w-[960px] max-desk:h-[calc(var(--viewport-height)*0.9)]"
                : undefined
            }
          >
            <DialogHeader>
              <DialogTitle>{t(($) => $.files.diskChanged)}</DialogTitle>
            </DialogHeader>
            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4">
              <p className="break-all text-xs">{dialog.disk?.target.path ?? draft.path}</p>
              {draft.error instanceof ApiError && draft.error.code === "conflict" && (
                <p className="text-sm">{t(($) => $.files.saveConflict)}</p>
              )}
              {busy === "checking" && <p role="status">{t(($) => $.files.checking)}</p>}
              {dialog.showDiskText && dialog.disk && (
                <DiskReader disk={dialog.disk} draftText={draft.state!.doc.toString()} />
              )}
              {!!dialog.error && (
                <div role="alert" className="text-sm text-destructive">
                  <ErrorNotice error={dialog.error} />
                </div>
              )}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={close}>
                {t(($) => $.common.cancel)}
              </Button>
              {!!dialog.error && (
                <Button variant="outline" disabled={disabled} onClick={() => void check()}>
                  {t(($) => $.files.checkDisk)}
                </Button>
              )}
              {dialog.error instanceof ApiError &&
                dialog.error.code === "not_found" &&
                onSaveAs && (
                  <Button
                    variant="outline"
                    onClick={() => {
                      close();
                      onSaveAs();
                    }}
                  >
                    {t(($) => $.files.saveAs)}
                  </Button>
                )}
              {!dialog.showDiskText && dialog.disk && (
                <Button
                  ref={viewChanges}
                  onClick={() => setDialog({ ...dialog, showDiskText: true })}
                >
                  {t(($) => $.files.viewChanges)}
                </Button>
              )}
              {dialog.showDiskText && dialog.disk && (
                <Button variant="outline" disabled={!!busy} onClick={loadDisk}>
                  {t(($) => $.files.loadDisk)}
                </Button>
              )}
              {dialog.showDiskText && dialog.disk && (
                <Button
                  variant="destructive"
                  disabled={!!dialog.error || !store.canSave(draft) || !!unavailable}
                  onClick={() => void overwrite()}
                >
                  {t(($) => $.files.overwriteVersion)}
                </Button>
              )}
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    ),
  };
}
