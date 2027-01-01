import { useSyncExternalStore, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import type { GitStatus, RpcParams } from "@kiteline/shared/protocol";
import { Button } from "../components/ui/button";
import { Textarea } from "../components/ui/textarea";
import { useRevisionGuard } from "../lib/activation";
import type { TextDraft, TextDraftState } from "../lib/text-draft";
import { DraftSaveWarning } from "../workspace/review-draft";

export function CommitBox({
  draft,
  status,
  branch,
  hideForm,
  disabled,
  onCommit,
}: {
  draft: TextDraft;
  status?: GitStatus;
  branch: string;
  hideForm: boolean;
  disabled: boolean;
  onCommit(params: Pick<RpcParams<"git.commit">, "message" | "indexToken">): void;
}): ReactElement | null {
  const { t } = useTranslation();

  const draftState: TextDraftState = useSyncExternalStore(draft.subscribe, draft.snapshot);
  const message: string = draftState.text;
  const warning: ReactElement | null = draftState.storageError ? <DraftSaveWarning /> : null;

  const indexToken: string | undefined = status?.indexToken;
  const guard: ReturnType<typeof useRevisionGuard> = useRevisionGuard(indexToken);

  if (hideForm) {
    return warning;
  }

  if (!status?.totalCount && !message) {
    return null;
  }

  let reason: string | undefined;

  if (status?.hasConflicts) {
    reason = t(($) => $.git.commitConflicts);
  } else if (status?.stagedCount === 0) {
    reason = t(($) => $.git.commitNoStaged);
  } else if (status && !indexToken) {
    reason = t(($) => $.git.commitUnverified);
  }

  const canCommit: boolean = !disabled && !reason && !!message.trim();

  function submit(): void {
    if (indexToken && canCommit) {
      onCommit({ message, indexToken });
    }
  }

  return (
    <div className="commit-strip shrink-0 border-t border-border p-1">
      {warning}
      <div className="commit-form">
        <div className="commit-message" data-text={message}>
          <Textarea
            className="placeholder:text-muted-foreground"
            aria-label={t(($) => $.git.commitMessage, { branch })}
            placeholder={t(($) => $.git.commitPlaceholder)}
            rows={1}
            value={message}
            onChange={(event) => draft.setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) {
                return;
              }

              if (event.ctrlKey || event.metaKey) {
                event.preventDefault();
                submit();
              }
            }}
          />
        </div>
        <p className="commit-note truncate pl-1 text-xs text-muted-foreground">
          {reason ?? branch}
        </p>
        <Button
          {...guard}
          disabled={!indexToken || !canCommit}
          focusableWhenDisabled
          title={reason}
          onClick={submit}
        >
          {t(($) => $.git.commit)}
        </Button>
      </div>
    </div>
  );
}
