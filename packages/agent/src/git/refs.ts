import {
  AppError,
  asError,
  gitReportedError,
  OperationError,
  type Repo,
  type HeadIdentity,
  type GitOperation,
  type GitOutput,
  type GitWriteFailure,
  type RpcParams,
  type RpcResult,
} from "@kiteline/shared/protocol";
import { gitProgressError, gitRead, gitWrite } from "./process.js";
import { commandLine } from "./format.js";
import { resolveCommitOid } from "./history.js";
import {
  readCommitState,
  readGitWriteState,
  readOperationPlan,
  type OperationPlan,
} from "./in-progress.js";
import { boundedPatch } from "./diff.js";
import { diffOptions, headIdentity } from "./observe.js";
import { observeIndex } from "./status.js";
import { readRebaseAbortBlockers } from "./changes.js";

function commitTargetChanged(
  message: string = "The commit target or staged contents changed. Nothing was committed.",
): AppError {
  return new AppError("conflict", message, { reason: "commit_changed" });
}

async function checkCommitTarget(
  repo: Repo,
  indexToken: string,
  signal: AbortSignal,
): Promise<HeadIdentity> {
  const observation = await observeIndex(repo, signal);

  if (observation.hasConflicts) {
    throw commitTargetChanged("Repository still has unresolved conflicts");
  }

  if (!observation.stagedCount) {
    throw commitTargetChanged("No staged changes");
  }

  const current = await readCommitState(repo, observation, signal);

  if (current.indexToken !== indexToken) {
    throw commitTargetChanged();
  }

  return observation.head;
}

export async function commit(
  repo: Repo,
  message: string,
  indexToken: string,
  signal: AbortSignal,
): Promise<RpcResult<"git.commit">> {
  await checkCommitTarget(repo, indexToken, signal);
  const tree = (await gitWrite(repo.rootPath, ["write-tree"], signal)).stdout.trim();

  const before = await checkCommitTarget(repo, indexToken, signal);

  // Another writer could have changed the index while write-tree ran.
  const difference = await gitRead(
    repo.rootPath,
    ["diff", "--cached", "--quiet", ...diffOptions, tree, "--"],
    signal,
    { allowedCodes: [0, 1] },
  );

  if (difference.code !== 0) {
    throw commitTargetChanged();
  }

  let summary: GitOutput;

  try {
    // A post-commit hook can move HEAD. Ask Git to print this commit's full ID.
    summary = await gitWrite(
      repo.rootPath,
      ["-c", `core.abbrev=${tree.length}`, "-c", "color.ui=false", "commit", "-F", "-"],
      signal,
      { input: message },
    );
  } catch (error) {
    if (!(error instanceof OperationError) || !gitReportedError(error)) {
      throw error;
    }

    // A failed verification must not replace the command's diagnostics.
    const after = await headIdentity(repo.rootPath, signal).catch(() => undefined);

    if (after && after.oid === before.oid && after.symbolicRef === before.symbolicRef) {
      throw gitProgressError(error, { progressed: false, result: { headUnchanged: true } });
    }

    throw error;
  }

  const reportedOid: string | undefined = /^\[[^\r\n]+? ([a-f0-9]{40}|[a-f0-9]{64})\](?:\s|$)/.exec(
    summary.stdout,
  )?.[1];

  const commitOid: string | undefined =
    reportedOid?.length === tree.length ? reportedOid : undefined;

  try {
    if (!commitOid) {
      throw new AppError("io_error", "Git did not report the new commit ID");
    }

    const result = await gitRead(
      repo.rootPath,
      ["diff", ...diffOptions, "--no-renames", "--submodule=short", tree, commitOid, "--"],
      signal,
      { truncate: true },
    );

    if (!result.bytes.length) {
      return { commitOid };
    }

    const unexpectedChanges = boundedPatch(result.text, result.truncated, commitOid.length);

    return { commitOid, unexpectedChanges };
  } catch (error) {
    const known: GitWriteFailure = { ...summary, committed: true, commitOid };

    throw OperationError.from(asError(error), "unknown", known);
  }
}

function runGitSwitch(repo: Repo, name: string, signal: AbortSignal): ReturnType<typeof gitWrite> {
  return gitWrite(
    repo.rootPath,
    ["switch", "--no-recurse-submodules", "--no-overwrite-ignore", "--", name],
    signal,
  );
}

export async function createBranch(
  repo: Repo,
  {
    name,
    startOid,
    switch: switchTo,
  }: Pick<RpcParams<"git.branch.create">, "name" | "startOid" | "switch">,
  signal: AbortSignal,
): Promise<RpcResult<"git.branch.create">> {
  const start = startOid
    ? await resolveCommitOid(repo, startOid, signal)
    : (await headIdentity(repo.rootPath, signal)).oid;

  if (!start) {
    throw new AppError("conflict", "Current repository has no commits yet");
  }

  const created: GitOutput = await gitWrite(
    repo.rootPath,
    ["-c", "submodule.recurse=false", "branch", "--", name, start],
    signal,
  );

  if (!switchTo) {
    return created;
  }

  try {
    return await runGitSwitch(repo, name, signal);
  } catch (error) {
    const head: HeadIdentity | undefined = await headIdentity(repo.rootPath, signal).catch(
      () => undefined,
    );

    throw gitProgressError(error, {
      progressed: true,
      result: {
        created: true,
        ...(head ? { head, switched: head.symbolicRef === `refs/heads/${name}` } : {}),
      },
    });
  }
}

async function checkBranch(repo: Repo, name: string, refOid: string, signal: AbortSignal) {
  const actual = await gitRead(
    repo.rootPath,
    ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`],
    signal,
    { allowedCodes: [0, 1] },
  );

  if (actual.code !== 0 || commandLine(actual.bytes) !== refOid) {
    throw new AppError("conflict", "Target branch has changed; refresh");
  }
}

export async function switchBranch(
  repo: Repo,
  name: string,
  refOid: string,
  signal: AbortSignal,
): Promise<RpcResult<"git.branch.switch">> {
  await checkBranch(repo, name, refOid, signal);

  return runGitSwitch(repo, name, signal);
}

export async function deleteBranch(
  repo: Repo,
  name: string,
  refOid: string,
  signal: AbortSignal,
): Promise<RpcResult<"git.branch.delete">> {
  await checkBranch(repo, name, refOid, signal);

  return gitWrite(repo.rootPath, ["branch", "-d", "--", name], signal);
}

async function readCurrentOperation(
  repo: Repo,
  signal: AbortSignal,
  planBeforeWrite?: OperationPlan,
): Promise<{ head: HeadIdentity; indexDigest: string; operation: GitOperation | undefined }> {
  const observation = await observeIndex(repo, signal);
  const { operation } = await readGitWriteState(repo, observation, signal, planBeforeWrite);

  return { head: observation.head, indexDigest: observation.token, operation };
}

export async function finishOperation(
  repo: Repo,
  kind: string,
  token: string,
  action: "continue" | "abort",
  signal: AbortSignal,
): Promise<RpcResult<"git.continue" | "git.abort">> {
  // Read the queue and message before checking for edits that Git might discard or commit.
  const plan = await readOperationPlan(repo, signal);

  const blocked =
    kind === "rebase" && action === "abort"
      ? await readRebaseAbortBlockers(repo, signal)
      : undefined;

  const current = await readCurrentOperation(repo, signal, plan);
  const operation = current.operation;

  if (operation?.kind === "unknown" && operation.reason) {
    throw new AppError("conflict", operation.reason);
  }

  if (!operation?.token || operation.kind !== kind || operation.token !== token) {
    throw new AppError(
      "conflict",
      "Git operation or index changed. Review the staged changes and conflicts again.",
      { reason: "operation_changed" },
    );
  }

  if (!(action === "continue" ? operation.canContinue : operation.canAbort)) {
    throw new AppError("conflict", operation.reason ?? "Current operation does not apply");
  }

  blocked?.check("Back up unstaged changes outside the conflicts before aborting the rebase.");

  try {
    return await gitWrite(repo.rootPath, [kind, `--${action}`], signal, {
      env: { GIT_EDITOR: "true" },
    });
  } catch (error) {
    const after = await readCurrentOperation(repo, signal).catch(() => undefined);

    if (!after) {
      throw error;
    }

    const moved = after.indexDigest !== current.indexDigest || !after.operation;

    throw gitProgressError(error, {
      progressed: moved,
      result: { headOid: after.head.oid, operationAfter: after.operation },
    });
  }
}
