import {
  AppError,
  asError,
  OperationError,
  type Repo,
  type RpcResult,
} from "@kiteline/shared/protocol";
import { gitProgressError, gitRead, gitWrite, readAfterWrite } from "./process.js";
import { commandLine } from "./format.js";
import { resolveCommitOid } from "./history.js";
import {
  readCommitState,
  readGitWriteState,
  readOperationPlan,
  type OperationPlan,
} from "./in-progress.js";
import { headIdentity, observeIndex } from "./observe.js";
import { readRebaseAbortBlockers } from "./changes.js";

export async function commit(repo: Repo, message: string, indexToken: string, signal: AbortSignal) {
  const observation = await observeIndex(repo, signal);

  if (observation.hasConflicts) {
    throw new AppError("conflict", "Repository still has unresolved conflicts");
  }

  if (!observation.hasStagedChanges) {
    throw new AppError("conflict", "No staged changes");
  }

  const current = await readCommitState(repo, observation, signal);

  if (current.indexToken !== indexToken) {
    throw new AppError(
      "conflict",
      "The commit target or index changed. Refresh before committing.",
    );
  }

  await gitWrite(repo.rootPath, ["commit", "-F", "-"], signal, { input: message });

  return readAfterWrite({ committed: true }, async () => {
    const head = await headIdentity(repo.rootPath, signal);

    if (!head.oid) {
      throw new AppError("io_error", "HEAD is unreadable; refresh to verify");
    }

    return { commitOid: head.oid };
  });
}

function runGitSwitch(repo: Repo, name: string, signal: AbortSignal) {
  return gitWrite(
    repo.rootPath,
    ["switch", "--no-recurse-submodules", "--no-overwrite-ignore", "--", name],
    signal,
  );
}

export async function createBranch(
  repo: Repo,
  name: string,
  startOid: string | undefined,
  switchTo: boolean,
  signal: AbortSignal,
) {
  const start = startOid
    ? await resolveCommitOid(repo, startOid, signal)
    : (await headIdentity(repo.rootPath, signal)).oid;

  if (!start) {
    throw new AppError("conflict", "Current repository has no commits yet");
  }

  await gitWrite(
    repo.rootPath,
    ["-c", "submodule.recurse=false", "branch", "--", name, start],
    signal,
  );

  if (switchTo) {
    try {
      await runGitSwitch(repo, name, signal);
    } catch (error) {
      const reason = asError(error);
      const head = await headIdentity(repo.rootPath, signal).catch(() => undefined);
      const switched = head?.symbolicRef === `refs/heads/${name}`;

      throw new OperationError(
        reason.code,
        `Branch created${switched ? " and switched to, but Git reported an error" : "; the switch command did not complete normally"}: ${reason.message}`,
        "partial",
        { created: true, ...(head ? { switched, head } : {}) },
        reason.details,
      );
    }
  }

  return {
    created: true,
    switched: switchTo,
    head: await readAfterWrite({ created: true, switched: switchTo }, () =>
      headIdentity(repo.rootPath, signal),
    ),
  };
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
  await runGitSwitch(repo, name, signal);

  return {
    head: await readAfterWrite({ switched: true }, () => headIdentity(repo.rootPath, signal)),
  };
}

export async function deleteBranch(
  repo: Repo,
  name: string,
  refOid: string,
  signal: AbortSignal,
): Promise<RpcResult<"git.branch.delete">> {
  await checkBranch(repo, name, refOid, signal);
  await gitWrite(repo.rootPath, ["branch", "-d", "--", name], signal);

  return { deleted: true };
}

async function readCurrentOperation(
  repo: Repo,
  signal: AbortSignal,
  planBeforeWrite?: OperationPlan,
) {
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
) {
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

  let result;

  try {
    result = await gitWrite(repo.rootPath, [kind, `--${action}`], signal, {
      env: { GIT_EDITOR: "true" },
    });
  } catch (error) {
    const after = await readCurrentOperation(repo, signal).catch(() => undefined);

    if (!after) {
      throw error;
    }

    const moved = after.indexDigest !== current.indexDigest || !after.operation;

    throw gitProgressError(error, moved, {
      headOid: after.head.oid,
      operationAfter: after.operation,
    });
  }

  const after = await readAfterWrite(result, () => readCurrentOperation(repo, signal));

  return { headOid: after.head.oid, operationAfter: after.operation, ...result };
}
