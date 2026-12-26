import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { AppError, asError, type GitOperation, type Repo } from "@kiteline/shared/protocol";
import { gitRead } from "./process.js";
import { commandLine, utf8 } from "./format.js";
import type { IndexObservation } from "./status.js";

const operationRefs = [
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "REBASE_HEAD",
  "ORIG_HEAD",
  "MERGE_AUTOSTASH",
] as const;

const stepLineBytes = 64 * 1024;
const commentPrefixBytes = 4096;

async function readStateInfo(gitDir: string, name: string, signal: AbortSignal) {
  signal.throwIfAborted();
  try {
    return await lstat(join(gitDir, name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

async function readMarkerDigest(
  gitDir: string,
  name: string,
  signal: AbortSignal,
  onData?: (bytes: Buffer) => void,
): Promise<string | undefined> {
  const metadata = await readStateInfo(gitDir, name, signal);

  if (!metadata) {
    return;
  }

  if (!metadata.isFile()) {
    throw new AppError("io_error", `${name} is not a regular state file`);
  }

  const file = await open(
    join(gitDir, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );

  try {
    if (!(await file.stat()).isFile()) {
      throw new AppError("io_error", `${name} is not a regular state file`);
    }

    const stream = file.createReadStream({ signal });
    const digest = createHash("sha256");

    try {
      const chunks: AsyncIterable<Buffer> = stream;

      for await (const bytes of chunks) {
        signal.throwIfAborted();
        digest.update(bytes);
        onData?.(bytes);
      }

      return digest.digest("hex");
    } catch (error) {
      // A file stream reports AbortError even when the request timed out.
      signal.throwIfAborted();
      throw error;
    } finally {
      stream.destroy();
    }
  } finally {
    await file.close();
  }
}

async function readReftableRoots(repo: Repo, signal: AbortSignal): Promise<Map<string, string>> {
  // A short rev-parse lookup can resolve a branch named CHERRY_PICK_HEAD after --quit.
  const result = await gitRead(
    repo.rootPath,
    ["for-each-ref", "--include-root-refs", "--format=%(refname) %(objectname)", ...operationRefs],
    signal,
  );

  const roots = new Map<string, string>();

  for (const line of commandLine(result.bytes).split("\n")) {
    const [name, oid] = line.split(" ");

    if (name && oid) {
      roots.set(name, oid);
    }
  }

  return roots;
}

interface CommitState {
  indexToken: string;
  mergeHead?: string;
  cherryPickHead?: string;
  readRoot(name: (typeof operationRefs)[number]): Promise<string | undefined>;
}

export async function readCommitState(
  repo: Repo,
  observation: IndexObservation,
  signal: AbortSignal,
): Promise<CommitState> {
  const roots = observation.reftable ? await readReftableRoots(repo, signal) : undefined;

  async function readRoot(name: (typeof operationRefs)[number]): Promise<string | undefined> {
    return roots ? roots.get(name) : readMarkerDigest(repo.gitDir, name, signal);
  }

  // A merge or cherry-pick inside a rebase can still set the parents or author of git commit.
  const mergeHead = await readMarkerDigest(repo.gitDir, "MERGE_HEAD", signal);
  const cherryPickHead = await readRoot("CHERRY_PICK_HEAD");
  let indexToken = observation.token;

  if (mergeHead || cherryPickHead) {
    const mergeMode = mergeHead
      ? await readMarkerDigest(repo.gitDir, "MERGE_MODE", signal)
      : undefined;

    indexToken = createHash("sha256")
      .update(JSON.stringify({ indexToken, mergeHead, mergeMode, cherryPickHead }))
      .digest("hex");
  }

  return { indexToken, mergeHead, cherryPickHead, readRoot };
}

async function readSteps(gitDir: string, name: string, comment: string, signal: AbortSignal) {
  const commandKinds = new Set<string>();
  let pending: Buffer = Buffer.alloc(0);

  function line(bytes: Buffer) {
    const value = bytes
      .toString()
      .replace(/^[ \t]+/, "")
      .replace(/\r$/, "");

    if (!value || (comment && value.startsWith(comment))) {
      return;
    }

    const word = value.split(/[ \t]/, 1)[0]!;

    commandKinds.add(["pick", "p", "revert"].includes(word) ? word : "other");
  }

  const digest = await readMarkerDigest(gitDir, name, signal, (bytes) => {
    let start = 0;

    while (start < bytes.length) {
      const end = bytes.indexOf(10, start);
      const part = bytes.subarray(start, end < 0 ? bytes.length : end);

      if (pending.length + part.length > stepLineBytes) {
        throw new AppError(
          "limit_exceeded",
          `${name} contains a line exceeding the state read size limit`,
        );
      }

      pending = pending.length ? Buffer.concat([pending, part]) : part;
      if (end < 0) {
        break;
      }

      line(pending);
      pending = Buffer.alloc(0);
      start = end + 1;
    }
  });

  if (pending.length) {
    line(pending);
  }

  return { commandKinds, digest };
}

async function readCommentPrefix(repo: Repo, signal: AbortSignal): Promise<string> {
  try {
    const result = await gitRead(repo.rootPath, ["stripspace", "--comment-lines"], signal, {
      input: "\n",
      maxBytes: commentPrefixBytes,
    });

    return commandLine(result.bytes);
  } catch {
    signal.throwIfAborted();

    return "";
  }
}

async function readOperationDirectory(
  repo: Repo,
  signal: AbortSignal,
): Promise<
  | {
      directory: string;
      names: string[];
      commandKinds: string[];
      continueBlock: string | undefined;
      digest: string;
    }
  | {
      directory: undefined;
      names?: never;
      commandKinds?: never;
      continueBlock?: never;
      digest?: never;
    }
> {
  for (const directory of ["rebase-merge", "rebase-apply", "sequencer"]) {
    const info = await readStateInfo(repo.gitDir, directory, signal);

    if (!info) {
      continue;
    }

    if (!info.isDirectory()) {
      throw new AppError("io_error", `${directory} state is unreadable`);
    }

    const entries = await readdir(join(repo.gitDir, directory), { encoding: "buffer" });
    const names = entries.map(utf8).sort();
    const comment = directory === "rebase-merge" ? await readCommentPrefix(repo, signal) : "#";
    const commandKinds: string[] = [];
    const hash = createHash("sha256");

    // A replacement can differ only in the next numbered patch, even at the same HEAD and index.
    for (const entry of names) {
      const name = `${directory}/${entry}`;
      let digest: string | undefined;

      if (["rebase-merge/git-rebase-todo", "rebase-merge/done", "sequencer/todo"].includes(name)) {
        const steps = await readSteps(repo.gitDir, name, comment, signal);

        digest = steps.digest;
        commandKinds.push(...steps.commandKinds);
      } else {
        digest = await readMarkerDigest(repo.gitDir, name, signal);
      }

      if (!digest) {
        throw new AppError("io_error", `${name} disappeared while reading the Git operation`);
      }

      hash.update(JSON.stringify([name, digest]));
    }

    let continueBlock: string | undefined;

    if (directory === "rebase-merge") {
      if (!comment) {
        continueBlock = "Cannot determine the Git comment prefix; continue in the terminal";
      } else if (commandKinds.some((word) => word !== "pick" && word !== "p")) {
        continueBlock = "This rebase contains special steps; continue in the terminal";
      }
    }

    return { directory, names, commandKinds, continueBlock, digest: hash.digest("hex") };
  }

  return { directory: undefined };
}

function readMergeMessage(repo: Repo, signal: AbortSignal): Promise<string | undefined> {
  return readMarkerDigest(repo.gitDir, "MERGE_MSG", signal);
}

export type OperationPlan = Awaited<ReturnType<typeof readOperationDirectory>> & {
  mergeMessage: string | undefined;
};

export async function readOperationPlan(repo: Repo, signal: AbortSignal): Promise<OperationPlan> {
  const plan = await readOperationDirectory(repo, signal);
  const mergeMessage = await readMergeMessage(repo, signal);

  return { ...plan, mergeMessage };
}

async function readOperationState(
  repo: Repo,
  commit: CommitState,
  signal: AbortSignal,
  scannedPlan?: OperationPlan,
): Promise<
  { kind: GitOperation["kind"]; token: string; continueBlock: string | undefined } | undefined
> {
  const plan = scannedPlan ?? (await readOperationDirectory(repo, signal));
  const revertHead = await commit.readRoot("REVERT_HEAD");
  let kind: GitOperation["kind"] = "unknown";

  if (plan.directory === "rebase-merge") {
    kind = "rebase";
  } else if (plan.directory === "rebase-apply") {
    if (plan.names.includes("applying")) {
      kind = "am";
    } else if (plan.names.includes("rebasing")) {
      kind = "rebase";
    }
  } else if (commit.cherryPickHead) {
    kind = "cherry-pick";
  } else if (revertHead) {
    kind = "revert";
  } else if (plan.directory === "sequencer") {
    if (plan.commandKinds.length === 1) {
      const [command] = plan.commandKinds;

      if (command === "pick") {
        kind = "cherry-pick";
      } else if (command === "revert") {
        kind = "revert";
      }
    }
  } else if (commit.mergeHead) {
    kind = "merge";
  } else {
    return;
  }

  const mergeMessage = scannedPlan
    ? scannedPlan.mergeMessage
    : await readMergeMessage(repo, signal);

  const mergeAutostash = commit.mergeHead ? await commit.readRoot("MERGE_AUTOSTASH") : undefined;
  const rebaseHead = kind === "rebase" ? await commit.readRoot("REBASE_HEAD") : undefined;
  const originalHead = kind === "am" ? await commit.readRoot("ORIG_HEAD") : undefined;

  const token = createHash("sha256")
    .update(commit.indexToken)
    .update(
      JSON.stringify({
        kind,
        plan: plan.digest,
        revertHead,
        mergeMessage,
        mergeAutostash,
        rebaseHead,
        originalHead,
      }),
    )
    .digest("hex");

  return { kind, token, continueBlock: plan.continueBlock };
}

export async function readGitWriteState(
  repo: Repo,
  observation: IndexObservation,
  signal: AbortSignal,
  planBeforeWrite?: OperationPlan,
): Promise<{ operation?: GitOperation; indexToken?: string }> {
  let indexToken: string | undefined;

  try {
    const commit = await readCommitState(repo, observation, signal);

    if (!observation.hasConflicts) {
      indexToken = observation.stagedCount ? commit.indexToken : observation.token;
    }

    const state = await readOperationState(repo, commit, signal, planBeforeWrite);

    if (!state) {
      return { indexToken };
    }

    if (state.kind === "unknown") {
      return {
        indexToken,
        operation: {
          kind: "unknown",
          canContinue: false,
          canAbort: false,
          reason: "Cannot identify the current Git operation; handle it in the terminal",
        },
      };
    }

    const blockedByConflicts = !state.continueBlock && observation.hasConflicts;

    const reason =
      state.continueBlock ??
      (blockedByConflicts ? "Resolve and stage conflicting files first" : undefined);

    return {
      indexToken,
      operation: {
        kind: state.kind,
        token: state.token,
        canContinue: !reason,
        canAbort: true,
        ...(reason ? { reason } : {}),
        ...(blockedByConflicts ? ({ blocked: "conflicts" } as const) : {}),
      },
    };
  } catch (error) {
    signal.throwIfAborted();
    if (planBeforeWrite) {
      throw error;
    }

    return {
      indexToken,
      operation: {
        kind: "unknown",
        canContinue: false,
        canAbort: false,
        reason: `Cannot read the Git operation: ${asError(error).message}`,
      },
    };
  }
}
