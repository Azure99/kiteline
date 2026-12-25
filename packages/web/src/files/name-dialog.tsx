import { ErrorNotice } from "../components/error-notice";
import { useTranslation } from "react-i18next";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { checkEntryName, type AgentEnvironment, type FileSource } from "@kiteline/shared/protocol";
import type { SelectedEntry } from "./selection";
import { ApiError, rpc } from "../lib/api";
import { Button } from "../components/ui/button";
import { PathField } from "./path-field";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "../components/ui/dialog";
import { childPath } from "./paths";
import { readController } from "../lib/read-controller";
import { deviceFilesResource } from "./read-resource";

export type NameAction =
  | { kind: "directory"; parent: string }
  | { kind: "rename"; entry: SelectedEntry };

export function FileNameDialog({
  deviceId,
  workspaceId,
  targetOS,
  action,
  blocked,
  rename,
  onClose,
  onDone,
}: {
  deviceId: string;
  workspaceId: string;
  targetOS: AgentEnvironment["os"] | undefined;
  action: NameAction;
  blocked: boolean;
  rename: (source: FileSource, name: string) => Promise<{ from: string; to: string }>;
  onClose: () => void;
  onDone: (result: { from?: string; to: string }) => void;
}): ReactElement {
  const { t } = useTranslation();

  const input = useRef<HTMLTextAreaElement>(null);
  const [name, setName] = useState(action.kind === "rename" ? action.entry.name : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [invalid, setInvalid] = useState(false);
  const sourceChanged = error instanceof ApiError && error.code === "source_changed";
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;

    return () => {
      alive.current = false;
    };
  }, []);

  const title =
    action.kind === "rename" ? t(($) => $.common.rename) : t(($) => $.files.newDirectory);

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (blocked || sourceChanged) {
      return;
    }

    try {
      checkEntryName(name, targetOS);
    } catch {
      setError(undefined);
      setInvalid(true);

      return;
    }

    setBusy(true);
    setError(undefined);
    setInvalid(false);
    const finishReads = readController.beginWrite(deviceFilesResource(deviceId));

    try {
      const result =
        action.kind === "rename"
          ? await rename(action.entry, name)
          : await rpc(deviceId, "files.create", {
              workspaceId,
              path: childPath(action.parent, name),
              kind: action.kind,
            }).then((entry) => ({ to: entry.path! }));

      if (alive.current) {
        onDone(result);
      }
    } catch (error) {
      setError(error);
    } finally {
      setBusy(false);
      void finishReads();
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) {
          alive.current = false;
          onClose();
        }
      }}
    >
      <DialogContent initialFocus={input}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <form onSubmit={(event) => void submit(event)} className="flex min-h-0 flex-col">
          <div className="space-y-3 overflow-auto p-4">
            <p className="break-all text-xs text-muted-foreground">
              {action.kind === "rename" ? action.entry.path : action.parent}
            </p>
            <PathField
              ref={input}
              aria-label={t(($) => $.common.name)}
              rows={2}
              value={name}
              onChange={(event) => setName(event.target.value)}
              disabled={busy}
            />
            {invalid && (
              <p role="alert" className="text-sm text-destructive">
                {t(($) => $.files.nameRequired)}
              </p>
            )}
            {!!error && (
              <div role="alert" className="break-words text-sm text-destructive">
                <ErrorNotice error={error} />
              </div>
            )}
            {blocked && (
              <p role="status" className="text-sm">
                {t(($) => $.files.saving)}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={onClose}>
              {t(($) => $.common.cancel)}
            </Button>
            <Button type="submit" disabled={busy || blocked || sourceChanged}>
              {busy ? t(($) => $.common.processing) : title}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
