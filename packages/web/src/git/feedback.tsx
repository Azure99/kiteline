import type { ReactElement, ReactNode } from "react";
import { gitReportedError } from "@kiteline/shared/protocol";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { IconButton } from "../components/icon-button";
import { Button } from "../components/ui/button";
import { ApiError } from "../lib/api";
import { gitProgressLabel, gitResultLabel } from "../i18n/git";
import { type GitActions, type GitWriteTarget, useGitActivity } from "./actions";
import { gitFileUpdateWarning, knownWriteResult } from "./outcome";

interface GitErrorDetails {
  reason?: string;
  blockedPaths?: string[];
  invalidPaths?: string[];
  truncated?: boolean;
}

function gitErrorDetails(error: unknown): GitErrorDetails | undefined {
  return error instanceof ApiError ? (error.details as GitErrorDetails | undefined) : undefined;
}

export function GitPathDetails({
  error,
  blockedHint,
  renderBlocked,
}: {
  error: unknown;
  blockedHint?: string;
  renderBlocked: (path: string) => ReactNode;
}): ReactElement {
  const { t } = useTranslation();

  const details = gitErrorDetails(error);

  return (
    <>
      {blockedHint && !!details?.blockedPaths?.length && <p>{blockedHint}</p>}
      {details?.blockedPaths?.map(renderBlocked)}
      {details?.invalidPaths?.map((path) => (
        <p key={path} className="break-all">
          {t(($) => $.git.invalidPath, { path })}
        </p>
      ))}
      {details?.truncated && <p>{t(($) => $.git.moreBlockedPaths)}</p>}
    </>
  );
}

export function GitFeedback({
  actions,
  target,
  onLocate,
  onTerminal,
}: {
  actions: GitActions;
  target: GitWriteTarget;
  onLocate: (path: string) => void;
  onTerminal: () => void;
}): ReactElement | null {
  const { t } = useTranslation();

  const { request, completion } = useGitActivity(actions, target);
  const otherRequest = request ? undefined : actions.pending(target);

  const blocked = otherRequest && (
    <div
      role="status"
      className="shrink-0 border-b border-border px-3 py-2 text-xs text-muted-foreground"
    >
      {t(($) => $.git.repositoryBusy, { operation: gitProgressLabel(t, otherRequest) })}
    </div>
  );

  const error = request?.cancelError ?? completion?.error;

  const success = completion?.result;
  const known = knownWriteResult(error);
  const output = success && "stdout" in success ? success : known;

  const changedPaths =
    success && "changedPaths" in success ? success.changedPaths : known.changedPaths;

  const commit = success && "commitOid" in success ? success : undefined;
  const commitOid = commit?.commitOid ?? known.commitOid;

  let heading: string;

  if (request) {
    heading = gitProgressLabel(t, request);
  } else if (completion) {
    heading = gitResultLabel(t, completion);
  } else {
    return blocked ?? null;
  }

  const warning = completion && gitFileUpdateWarning(completion);
  let tone: string = error ? "text-destructive" : "text-muted-foreground";

  if (warning) {
    tone = "text-warning";
  }

  const method = request?.method ?? completion?.method;
  const outcome = completion?.outcome;

  let operationHint: string | undefined;

  if (outcome === "failed" && error instanceof ApiError && error.code === "conflict") {
    const details: GitErrorDetails | undefined = gitErrorDetails(error);

    if (details?.reason === "commit_changed") {
      operationHint = t(($) => $.git.commitRefused);
    } else if (details?.reason === "operation_changed") {
      operationHint = t(($) => $.git.operationChanged);
    } else if (method === "git.abort" && details?.blockedPaths !== undefined) {
      operationHint = t(($) => $.git.abortRebaseBlocked);
    }
  }

  const rejected: boolean = error instanceof ApiError && gitReportedError(error);
  const streams: (string | undefined)[] = [output.stdout, output.stderr];
  const parts: string[] = [...new Set(streams.filter((part): part is string => !!part))];

  // A nonzero exit already has a translated heading and the original Git output.
  const message: string | undefined = rejected ? undefined : error?.message;

  if (message && !parts.includes(message) && message !== output.stderr?.trim()) {
    parts.unshift(message);
  }

  const diagnostic = parts
    .join("\n")
    .split(/\r?\n/)
    .map((line) => {
      const afterClear = line.split("\r\u001b[K").at(-1)!;

      return afterClear
        .split("\r")
        .reduce((visible, segment) => segment + visible.slice(segment.length), "");
    })
    .join("\n");

  return (
    <div className="max-h-40 shrink-0 overflow-auto border-b border-border px-3 py-2 text-xs">
      {blocked}
      <div className="flex flex-wrap items-center gap-2">
        <div
          role={error || warning ? "alert" : "status"}
          className={`min-w-0 flex-1 break-words ${tone}`}
        >
          {heading}
        </div>
        {request && (
          <Button
            variant="ghost"
            disabled={request.cancelling}
            onClick={() => void actions.cancel(target)}
          >
            {request.cancelling
              ? t(($) => $.common.cancelling)
              : t(($) => $.common.cancelOperation)}
          </Button>
        )}
        {!!error && (
          <Button variant="ghost" onClick={onTerminal}>
            {t(($) => $.common.terminal)}
          </Button>
        )}
        {!request && (
          <IconButton label={t(($) => $.common.close)} onClick={() => actions.dismiss(target)}>
            <X />
          </IconButton>
        )}
      </div>
      {known.headUnchanged && <p>{t(($) => $.git.commitFailedHeadUnchanged)}</p>}
      {operationHint && <p className="mt-1 text-destructive">{operationHint}</p>}
      <GitPathDetails
        error={error}
        renderBlocked={(path) => (
          <button
            key={path}
            className="block min-h-9 max-w-full text-left break-all text-primary"
            onClick={() => onLocate(path)}
          >
            {path}
          </button>
        )}
      />
      {commitOid && (
        <p className="mt-1 break-all font-mono">
          {t(($) => $.git.commitResult)}: {commitOid}
        </p>
      )}
      {commit?.unexpectedChanges && (
        <div className="mt-2 space-y-1">
          <p role="alert" className="text-warning">
            {t(($) => $.git.committedChanges)}
          </p>
          <pre className="break-words whitespace-pre-wrap">{commit.unexpectedChanges.patch}</pre>
          {commit.unexpectedChanges.truncated && <p>{t(($) => $.git.truncatedChanges)}</p>}
        </div>
      )}
      {output.truncated && <p>{t(($) => $.git.outputTruncated)}</p>}
      {diagnostic && !operationHint && (
        <pre className="mt-1 break-words whitespace-pre-wrap">{diagnostic}</pre>
      )}
      {error instanceof ApiError && error.details !== undefined && (
        <details className="mt-1">
          <summary className="cursor-pointer py-1">{t(($) => $.common.details)}</summary>
          <pre className="break-words whitespace-pre-wrap">
            {JSON.stringify(
              {
                code: error.code,
                outcome: error.outcome,
                message: operationHint ? diagnostic : undefined,
                details: error.details,
              },
              null,
              2,
            )}
          </pre>
        </details>
      )}
      {!!changedPaths?.length && (
        <div className="mt-1">
          <p>{t(($) => $.git.changedPaths)}</p>
          {changedPaths.map((path) => (
            <button
              key={path}
              className="block min-h-9 max-w-full text-left break-all text-primary"
              onClick={() => onLocate(path)}
            >
              {path}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
