import type { ReactElement, ReactNode } from "react";
import type { RpcResult } from "@kiteline/shared/protocol";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { IconButton } from "../components/icon-button";
import { Button } from "../components/ui/button";
import { ApiError } from "../lib/api";
import { type GitActions, type GitTarget, useGitActivity } from "./actions";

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

type KnownWriteResult = Partial<
  RpcResult<"git.fetch"> & RpcResult<"git.stage"> & Pick<RpcResult<"git.commit">, "commitOid">
>;

function knownWriteResult(error: unknown): KnownWriteResult {
  const result = error instanceof ApiError ? error.result : undefined;

  if (!result || typeof result !== "object") {
    return {};
  }

  const known: KnownWriteResult = {};

  if ("commitOid" in result && typeof result.commitOid === "string") {
    known.commitOid = result.commitOid;
  }

  if ("changedPaths" in result && Array.isArray(result.changedPaths)) {
    known.changedPaths = result.changedPaths.filter(
      (path): path is string => typeof path === "string",
    );
  }

  if ("stdout" in result && typeof result.stdout === "string") {
    known.stdout = result.stdout;
  }

  if ("stderr" in result && typeof result.stderr === "string") {
    known.stderr = result.stderr;
  }

  known.truncated = "truncated" in result && result.truncated === true;

  return known;
}

export function GitFeedback({
  actions,
  target,
  onLocate,
  onTerminal,
}: {
  actions: GitActions;
  target: GitTarget;
  onLocate: (path: string) => void;
  onTerminal: () => void;
}) {
  const { t } = useTranslation();

  const { request, completion } = useGitActivity(actions, target);
  const error = request?.cancelError ?? completion?.error;

  const success = completion?.result;
  const known = knownWriteResult(error);
  const output = success && "stdout" in success ? success : known;

  const changedPaths =
    success && "changedPaths" in success ? success.changedPaths : known.changedPaths;

  const commit = success && "commitOid" in success ? success : undefined;
  const commitOid = commit?.commitOid ?? known.commitOid;

  const actionNames = {
    "git.stage": t(($) => $.git.stage),
    "git.unstage": t(($) => $.git.unstage),
    "git.commit": t(($) => $.git.commit),
    "git.discard": t(($) => $.git.discard),
    "git.branch.create": t(($) => $.git.createBranch),
    "git.branch.switch": t(($) => $.git.switchBranch),
    "git.branch.delete": t(($) => $.git.deleteBranch),
    "git.continue": t(($) => $.git.continue),
    "git.abort": t(($) => $.git.abort),
    "git.fetch": t(($) => $.git.fetch),
    "git.pull": t(($) => $.git.pull),
    "git.push": t(($) => $.git.push),
  };

  if (!request && !completion) {
    return null;
  }

  if (
    !request &&
    completion?.outcome === "succeeded" &&
    (completion.method === "git.stage" || completion.method === "git.unstage")
  ) {
    return null;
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

  const outcomeLabels = {
    succeeded: t(($) => $.files.succeeded),
    failed: t(($) => $.files.failed),
    partial: t(($) => $.files.partial),
    unknown: t(($) => $.files.unknown),
  };

  const parts = [
    ...new Set([output.stdout, output.stderr].filter((part): part is string => !!part)),
  ];

  // Git process errors copy stderr.trim() into message; display the original stderr once.
  if (error?.message && !parts.includes(error.message) && error.message !== output.stderr?.trim()) {
    parts.unshift(error.message);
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

  let heading: string;

  if (request) {
    heading = t(($) => (request.phase === "queued" ? $.git.actionQueued : $.git.actionRunning), {
      action: actionNames[request.method],
    });
  } else {
    heading = [method && actionNames[method], outcome && outcomeLabels[outcome]]
      .filter(Boolean)
      .join(" · ");
  }

  return (
    <div className="max-h-40 shrink-0 overflow-auto border-b border-border px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <div
          role={error ? "alert" : "status"}
          className={`min-w-0 flex-1 break-words ${error ? "text-destructive" : "text-muted-foreground"}`}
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
      {diagnostic && !operationHint && (
        <pre className="mt-1 break-words whitespace-pre-wrap">{diagnostic}</pre>
      )}
      {output.truncated && <p>{t(($) => $.git.outputTruncated)}</p>}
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
