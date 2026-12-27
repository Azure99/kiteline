import {
  AppError,
  integer,
  limits,
  optionalString,
  record,
  string,
  type FileProgress,
  type GitDiffSource,
  type GitEndpoint,
  type GitWriteMethod,
  type Repo,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
} from "@kiteline/shared/protocol";
import type { Repositories } from "./repos.js";
import type { GitWriteQueue } from "./queue.js";
import { status } from "./status.js";
import { readDiff, readDiffFiles } from "./diff.js";
import { compare } from "./compare.js";
import { branches, commitMessage, history, parseCommitOid, readCommitFile } from "./history.js";
import {
  checkedGitPaths,
  discard,
  discardScope,
  expectedChanges,
  gitPaths,
  reviewDiscard,
  stagePaths,
  unstagePaths,
} from "./changes.js";
import { commit, createBranch, deleteBranch, finishOperation, switchBranch } from "./refs.js";
import { expectedHead, readRemotes, syncRemote } from "./remotes.js";
import { gitRead } from "./process.js";

type GitMethod = Extract<RpcMethod, `git.${string}` | "repos.discover">;

type RawGitWriteParams<M extends GitWriteMethod> = { [K in keyof RpcParams<M>]?: unknown };

type RunQueuedGitWrite = <T>(
  operation: (repo: Repo) => Promise<T>,
  options?: { reserveWorktree: boolean },
) => Promise<T>;

type GitWriteHandlers = {
  [M in GitWriteMethod]: (
    params: RawGitWriteParams<M>,
    runQueuedWrite: RunQueuedGitWrite,
    signal: AbortSignal,
    context: { dataDir: string; admission: AbortSignal },
  ) => Promise<RpcResult<M>>;
};

async function checkBranchName(dataDir: string, name: string, signal: AbortSignal) {
  if (name.startsWith("-")) {
    throw new AppError("invalid_argument", "Branch name cannot start with -");
  }

  const result = await gitRead(dataDir, ["check-ref-format", `refs/heads/${name}`], signal, {
    allowedCodes: [0, 1],
  });

  if (result.code !== 0) {
    throw new AppError("invalid_argument", "Invalid branch name");
  }
}

const gitWriteHandlers = {
  "git.fetch": (params, runQueuedWrite, signal) => {
    const remote = optionalString(params.remote);

    return runQueuedWrite((repo) => syncRemote(repo, { kind: "fetch", remote }, signal));
  },
  "git.pull": (params, runQueuedWrite, signal) => {
    const head = expectedHead(params.expectedHead);

    return runQueuedWrite(
      (repo) => syncRemote(repo, { kind: "pull", expectedHead: head }, signal),
      { reserveWorktree: true },
    );
  },
  "git.push": (params, runQueuedWrite, signal) => {
    const head = expectedHead(params.expectedHead);

    return runQueuedWrite((repo) => syncRemote(repo, { kind: "push", expectedHead: head }, signal));
  },
  "git.continue": (params, runQueuedWrite, signal) => {
    const expected = record(params.expectedOperation);
    const kind = string(expected.kind);
    const token = string(expected.token);

    return runQueuedWrite((repo) => finishOperation(repo, kind, token, "continue", signal), {
      reserveWorktree: true,
    });
  },
  "git.abort": (params, runQueuedWrite, signal) => {
    const expected = record(params.expectedOperation);
    const kind = string(expected.kind);
    const token = string(expected.token);

    return runQueuedWrite((repo) => finishOperation(repo, kind, token, "abort", signal), {
      reserveWorktree: true,
    });
  },
  "git.commit": (params, runQueuedWrite, signal) => {
    const message = string(params.message, "message", limits.controlMessageBytes);

    if (!message.trim()) {
      throw new AppError("invalid_argument", "Enter a commit message");
    }

    const indexToken = string(params.indexToken);

    return runQueuedWrite((repo) => commit(repo, message, indexToken, signal));
  },
  "git.branch.create": async (params, runQueuedWrite, signal, context) => {
    const switchToBranch = params.switch;

    if (typeof switchToBranch !== "boolean") {
      throw new AppError("invalid_argument", "Choose whether to switch branches");
    }

    const name = string(params.name);
    const startOid = optionalString(params.startOid);

    if (startOid !== undefined) {
      parseCommitOid(startOid);
    }

    await checkBranchName(context.dataDir, name, context.admission);

    return runQueuedWrite((repo) => createBranch(repo, name, startOid, switchToBranch, signal), {
      reserveWorktree: switchToBranch,
    });
  },
  "git.branch.switch": async (params, runQueuedWrite, signal, context) => {
    const name = string(params.name);
    const refOid = string(params.refOid);

    await checkBranchName(context.dataDir, name, context.admission);

    return runQueuedWrite((repo) => switchBranch(repo, name, refOid, signal), {
      reserveWorktree: true,
    });
  },
  "git.branch.delete": async (params, runQueuedWrite, signal, context) => {
    const name = string(params.name);
    const refOid = string(params.refOid);

    await checkBranchName(context.dataDir, name, context.admission);

    return runQueuedWrite((repo) => deleteBranch(repo, name, refOid, signal));
  },
  "git.stage": (params, runQueuedWrite, signal) => {
    const changes = expectedChanges(params.expectedChanges);

    return runQueuedWrite((repo) => stagePaths(repo, changes, signal));
  },
  "git.unstage": (params, runQueuedWrite, signal) => {
    const changes = expectedChanges(params.expectedChanges);

    return runQueuedWrite((repo) => unstagePaths(repo, changes, signal));
  },
  "git.discard": (params, runQueuedWrite, signal) => {
    const paths = gitPaths(params.paths);
    const scope = discardScope(params.scope);
    const reviewToken = string(params.reviewToken);

    return runQueuedWrite(async (repo) =>
      discard(repo, await checkedGitPaths(repo, paths, signal), scope, reviewToken, signal),
    );
  },
} satisfies GitWriteHandlers;

function isGitWriteMethod(method: string): method is GitWriteMethod {
  return Object.hasOwn(gitWriteHandlers, method);
}

export function isGitMethod(method: RpcMethod): method is GitMethod {
  return method === "repos.discover" || method.startsWith("git.");
}

function comparisonEndpoint(value: unknown): GitEndpoint | undefined {
  if (value === undefined) {
    return;
  }

  const { oid, ref } = record(value);

  if (oid !== undefined && ref === undefined) {
    return { oid: string(oid) };
  }

  if (ref !== undefined && oid === undefined) {
    return { ref: string(ref) };
  }

  throw new AppError("invalid_argument", "Choose a commit or branch");
}

function diffSource(params: Record<string, unknown>): GitDiffSource {
  const side = params.side;

  switch (side) {
    case "worktree":
    case "staged":
      return { side };
    case "commit":
      return {
        side,
        commitOid: string(params.commitOid),
        parentOid: optionalString(params.parentOid),
      };
    case "compare":
      return { side, baseOid: string(params.baseOid), tipOid: optionalString(params.tipOid) };
    default:
      throw new AppError("invalid_argument", "Invalid diff side");
  }
}

function listOffset(value: unknown): number {
  return value === undefined ? 0 : integer(value, "offset", 0, Number.MAX_SAFE_INTEGER);
}

export async function gitRpc(
  method: GitMethod,
  params: Record<string, unknown>,
  signal: AbortSignal,
  context: {
    repos: Repositories;
    writes: GitWriteQueue;
    runningSignal?: AbortSignal;
    dataDir: string;
    notifyWritten: (workspaceId: string) => void;
  },
  progress?: (value: FileProgress) => void,
): Promise<RpcResult<GitMethod>> {
  const resolveRepository = () =>
    context.repos.resolve(string(params.workspaceId), string(params.repoId), signal);

  if (isGitWriteMethod(method)) {
    const workspaceId = string(params.workspaceId);
    const repoId = string(params.repoId);

    const runQueuedWrite: RunQueuedGitWrite = (operation, options) =>
      context.writes
        .run(workspaceId, repoId, signal, operation, { progress, ...options })
        .finally(() => context.notifyWritten(workspaceId));

    return await gitWriteHandlers[method](params, runQueuedWrite, context.runningSignal ?? signal, {
      dataDir: context.dataDir,
      admission: signal,
    });
  }

  switch (method) {
    case "git.compare":
      return (await compare({
        repo: await resolveRepository(),
        base: comparisonEndpoint(params.base),
        tip: comparisonEndpoint(params.tip),
        signal,
      })) satisfies RpcResult<typeof method>;
    case "git.remotes": {
      const repo = await resolveRepository();

      return (await readRemotes(repo, signal)) satisfies RpcResult<typeof method>;
    }

    case "git.review": {
      const repo = await resolveRepository();

      return (await reviewDiscard(
        repo,
        await checkedGitPaths(repo, gitPaths(params.paths), signal),
        discardScope(params.scope),
        signal,
      )) satisfies RpcResult<typeof method>;
    }

    case "repos.discover":
      return (await context.repos.discover(
        string(params.workspaceId),
        optionalString(params.scanCursor),
        signal,
      )) satisfies RpcResult<typeof method>;
    case "git.status":
      return (await status(
        await resolveRepository(),
        listOffset(params.offset),
        optionalString(params.expectedListToken),
        signal,
      )) satisfies RpcResult<typeof method>;
    case "git.diffFiles":
      return (await readDiffFiles(
        await resolveRepository(),
        diffSource(params),
        {
          offset: listOffset(params.offset),
          expectedListToken: optionalString(params.expectedListToken),
        },
        signal,
      )) satisfies RpcResult<typeof method>;
    case "git.diff":
      return (await readDiff(
        await resolveRepository(),
        diffSource(params),
        {
          path: string(params.path),
          oldPath: optionalString(params.oldPath),
          status: string(params.status),
        },
        signal,
      )) satisfies RpcResult<typeof method>;
    case "git.history":
      return (await history(
        await resolveRepository(),
        optionalString(params.anchorOid),
        listOffset(params.offset),
        signal,
      )) satisfies RpcResult<typeof method>;
    case "git.commitMessage":
      return (await commitMessage(
        await resolveRepository(),
        string(params.commitOid),
        signal,
      )) satisfies RpcResult<typeof method>;
    case "git.commitFile":
      return (await readCommitFile(
        await resolveRepository(),
        string(params.commitOid),
        string(params.path),
        signal,
      )) satisfies RpcResult<typeof method>;
    case "git.branches":
      return (await branches(await resolveRepository(), signal)) satisfies RpcResult<typeof method>;
    default: {
      const unhandled: never = method;

      throw new AppError("unsupported", `Unsupported operation: ${unhandled}`);
    }
  }
}
