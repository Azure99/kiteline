import { useTranslation } from "react-i18next";
import { useState, type ReactElement } from "react";
import { GitBranch } from "lucide-react";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { ErrorNotice } from "../components/error-notice";
import { gitProgressLabel } from "../i18n/git";
import { ApiError } from "../lib/api";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { type GitActions, type GitWriteTarget, useGitActivity } from "./actions";

export function BranchDialog({
  target,
  actions,
  startOid,
  onClose,
  programWarning,
}: {
  target: GitWriteTarget;
  actions: GitActions;
  startOid?: string;
  onClose: () => void;
  programWarning?: string;
}): ReactElement {
  const { t } = useTranslation();

  const [name, setName] = useState("");
  const [switchTo, setSwitchTo] = useState(true);
  const [attempted, setAttempted] = useState(false);
  const activity = useGitActivity(actions, target);
  const request = actions.pending(target);
  const error = activity.request?.cancelError ?? activity.completion?.error;

  async function create() {
    if (!name.trim() || request) {
      return;
    }

    setAttempted(true);

    const completion = await actions.run(target, "git.branch.create", {
      name: name.trim(),
      startOid,
      switch: switchTo,
    });

    if (!completion) {
      return;
    }

    if (
      completion.outcome === "failed" &&
      completion.error instanceof ApiError &&
      completion.error.code === "invalid_argument"
    ) {
      return;
    }

    onClose();
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t(($) => $.git.createBranch)}</DialogTitle>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <div className="space-y-3 overflow-auto p-4">
            {switchTo && programWarning && <p className="text-sm break-words">{programWarning}</p>}
            <label className="block space-y-1 text-sm">
              <span>{t(($) => $.git.branchName)}</span>
              <Input
                autoFocus
                value={name}
                disabled={!!request}
                onChange={(event) => setName(event.target.value)}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </label>
            {startOid && (
              <p className="break-all font-mono text-xs text-muted-foreground">{startOid}</p>
            )}
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={switchTo}
                disabled={!!request}
                onChange={(event) => setSwitchTo(event.target.checked)}
              />
              {t(($) => $.git.switchAfterCreate)}
            </label>
            {request && (
              <p role="status" className="text-sm">
                {gitProgressLabel(t, request)}
              </p>
            )}
            {attempted && error && (
              <div role="alert" className="break-words text-sm text-destructive">
                <ErrorNotice error={error} />
              </div>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t(($) => (request ? $.common.close : $.common.cancel))}
            </Button>
            <Button type="submit" disabled={!name.trim() || !!request}>
              <GitBranch />
              {t(($) => $.common.create)}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
