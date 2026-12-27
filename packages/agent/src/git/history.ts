import { agentLimits } from "../limits.js";
import { basename, dirname, normalize } from "node:path";
import {
  AppError,
  type Branch,
  type Commit,
  type GitHistory,
  type Repo,
  type RpcResult,
} from "@kiteline/shared/protocol";
import { relativePath } from "../files/paths.js";
import { gitRead } from "./process.js";
import { commandLine, literalPathspec, NulRecords, utf8 } from "./format.js";
import { emptyTree, headIdentity } from "./observe.js";

// Conservative space for each page's fields outside its item array.
const historyEnvelopeReserveBytes = 256;

const logFields: [oid: string, parents: string, author: string, time: string, subject: string] = [
  "%H",
  "%P",
  "%an",
  "%aI",
  "%s",
];

const branchRefPrefix = "refs/heads/";

export function parseCommitOid(oid: string) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) {
    throw new AppError("invalid_argument", "A full commit OID is required");
  }

  return oid;
}

export async function resolveCommitOid(
  repo: Repo,
  oid: string,
  signal: AbortSignal,
): Promise<string> {
  parseCommitOid(oid);

  const actual = commandLine(
    (await gitRead(repo.rootPath, ["rev-parse", "--verify", `${oid}^{commit}`], signal)).bytes,
  );

  if (actual !== oid) {
    throw new AppError("invalid_argument", "OID is not a commit object");
  }

  return actual;
}

export async function commitMessage(repo: Repo, oid: string, signal: AbortSignal) {
  const commit = await resolveCommitOid(repo, oid, signal);

  const output = await gitRead(
    repo.rootPath,
    [
      "show",
      "--no-show-signature",
      "--no-color",
      "--no-patch",
      "--encoding=UTF-8",
      "--format=format:%B",
      commit,
      "--",
    ],
    signal,
  );

  const result = { message: utf8(output.bytes) };

  if (Buffer.byteLength(JSON.stringify(result)) > agentLimits.resultBytes) {
    throw new AppError("limit_exceeded", "Commit message exceeds the size limit");
  }

  return result;
}

export async function history(
  repo: Repo,
  anchor: string | undefined,
  offset: number,
  signal: AbortSignal,
): Promise<GitHistory> {
  anchor ??= (await headIdentity(repo.rootPath, signal)).oid ?? undefined;
  if (!anchor) {
    return { commits: [] };
  }

  const anchorOid = await resolveCommitOid(repo, anchor, signal);
  const commits: Commit[] = [];
  let fields: string[] = [];
  let count = 0;
  let bytes = historyEnvelopeReserveBytes;
  let full = false;

  const reader = new NulRecords((record) => {
    fields.push(utf8(record));
    if (fields.length !== logFields.length) {
      return;
    }

    const [oid, parents, author, time, subject] = fields as typeof logFields;

    fields = [];
    const commit = { oid, parents: parents ? parents.split(" ") : [], author, time, subject };
    const size = Buffer.byteLength(JSON.stringify(commit)) + 1;

    if (size + historyEnvelopeReserveBytes > agentLimits.resultBytes) {
      throw new AppError("limit_exceeded", "A commit message exceeds the size limit");
    }

    count++;
    if (
      full ||
      commits.length >= agentLimits.listPageEntries ||
      bytes + size > agentLimits.resultBytes
    ) {
      full = true;

      return;
    }

    bytes += size;
    commits.push(commit);
  });

  await gitRead(
    repo.rootPath,
    [
      "log",
      "--no-show-signature",
      "--no-color",
      "--encoding=UTF-8",
      "-z",
      `--format=${logFields.join("%x00")}`,
      `--max-count=${agentLimits.listPageEntries + 1}`,
      `--skip=${offset}`,
      anchorOid,
      "--",
    ],
    signal,
    { onData: reader.data },
  );

  reader.end();
  if (fields.length) {
    throw new AppError("io_error", "Git commit record is incomplete");
  }

  return {
    commits,
    anchorOid,
    ...(count > commits.length ? { nextOffset: offset + commits.length } : {}),
  };
}

export async function resolveCommitRange(
  repo: Repo,
  oid: string,
  selectedParent: string | undefined,
  signal: AbortSignal,
): Promise<{ commit: string; base: string }> {
  const commit = await resolveCommitOid(repo, oid, signal);

  const value = commandLine(
    (
      await gitRead(
        repo.rootPath,
        ["show", "--no-show-signature", "--no-color", "--no-patch", "--format=%P", commit, "--"],
        signal,
      )
    ).bytes,
  );

  const parents = value ? value.split(" ") : [];

  if (selectedParent !== undefined && !parents.includes(selectedParent)) {
    throw new AppError("invalid_argument", "Selected OID is not a parent of this commit");
  }

  if (parents.length > 1 && !selectedParent) {
    throw new AppError("invalid_argument", "Select a parent of the merge commit");
  }

  const parentOid = selectedParent ?? parents[0];
  const base = parentOid ?? (await emptyTree(repo.rootPath, signal));

  return { commit, base };
}

export async function readCommitFile(
  repo: Repo,
  oid: string,
  path: string,
  signal: AbortSignal,
): Promise<RpcResult<"git.commitFile">> {
  path = relativePath(path);
  if (path === ".") {
    throw new AppError("invalid_argument", "Select a file within the repository");
  }

  const commit: string = await resolveCommitOid(repo, oid, signal);

  const entry = await gitRead(
    repo.rootPath,
    ["ls-tree", "-z", "--full-tree", commit, "--", literalPathspec(path)],
    signal,
  );

  if (!entry.bytes.length) {
    throw new AppError("not_found", "File not found in the selected commit");
  }

  // Read the blob itself, including symlink text. Never resolve it through the working tree.
  const header: string = entry.bytes.subarray(0, entry.bytes.indexOf("\t")).toString("ascii");
  const [, type, object] = header.split(" ");

  if (type !== "blob" || !object) {
    throw new AppError("unsupported", "Select a file in the selected commit");
  }

  const content = await gitRead(repo.rootPath, ["cat-file", "blob", object], signal);

  if (content.bytes.includes(0)) {
    throw new AppError("unsupported", "This version is a binary file");
  }

  const result = { text: utf8(content.bytes) };

  if (Buffer.byteLength(JSON.stringify(result)) > agentLimits.resultBytes) {
    throw new AppError("limit_exceeded", "File in this commit exceeds the size limit");
  }

  return result;
}

export async function branches(
  repo: Repo,
  signal: AbortSignal,
): Promise<RpcResult<"git.branches">> {
  const head = await headIdentity(repo.rootPath, signal);

  const output = await gitRead(
    repo.rootPath,
    [
      "for-each-ref",
      "--color=never",
      "--format=%(refname)%00%(objectname)%00%(worktreepath)%00",
      branchRefPrefix,
    ],
    signal,
  );

  // Git appends LF after our final %00. Worktree paths may themselves contain LF.
  const records = utf8(output.bytes).split("\0\n").slice(0, -1);

  const result: Branch[] = records.map((record) => {
    const [ref, oid, worktreePath] = record.split("\0") as [string, string, string];

    return {
      name: ref.slice(branchRefPrefix.length),
      oid,
      current: ref === head.symbolicRef,
      worktreePath: worktreePath ? normalize(worktreePath) : undefined,
    };
  });

  // Git also reports the bare main entry as a worktree path.
  const mainPath = basename(repo.commonDir) === ".git" ? dirname(repo.commonDir) : repo.commonDir;

  const bareRoot =
    result.some((branch) => branch.worktreePath === mainPath) &&
    commandLine(
      (
        await gitRead(
          repo.rootPath,
          [`--git-dir=${repo.commonDir}`, "rev-parse", "--is-bare-repository"],
          signal,
        )
      ).bytes,
    ) === "true";

  if (bareRoot) {
    for (const branch of result) {
      if (branch.worktreePath === mainPath) {
        branch.worktreePath = undefined;
      }
    }
  }

  if (Buffer.byteLength(JSON.stringify({ branches: result })) > agentLimits.resultBytes) {
    throw new AppError("limit_exceeded", "Branch list exceeds the size limit");
  }

  return { branches: result };
}
