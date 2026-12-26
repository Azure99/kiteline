import { createHash } from "node:crypto";
import { AppError, type HeadIdentity, type Repo } from "@kiteline/shared/protocol";
import { gitRead, gitHash } from "./process.js";
import { commandLine, NulRecords } from "./format.js";

export const diffOptions = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--relative=",
  "--ignore-submodules=none",
];

async function readHeadAndRefFormat(root: string, signal: AbortSignal) {
  const ref = await gitRead(root, ["symbolic-ref", "--quiet", "HEAD"], signal, {
    allowedCodes: [0, 1],
  });

  // --revs-only suppresses the unknown option on Git versions that predate reftable.
  const commit = await gitRead(
    root,
    ["rev-parse", "--revs-only", "--show-ref-format", "--verify", "--quiet", "HEAD"],
    signal,
    { allowedCodes: [0, 1] },
  );

  const lines = commandLine(commit.bytes).split("\n");
  const oid = commit.code === 0 ? lines.at(-1)! : null;

  const head: HeadIdentity = {
    symbolicRef: ref.code === 0 ? commandLine(ref.bytes) : null,
    oid,
  };

  return { head, reftable: lines.includes("reftable") };
}

export async function headIdentity(root: string, signal: AbortSignal) {
  return (await readHeadAndRefFormat(root, signal)).head;
}

export async function emptyTree(root: string, signal: AbortSignal) {
  // Use this repository's object format without writing the tree.
  return commandLine(
    (await gitRead(root, ["hash-object", "-t", "tree", "--stdin"], signal, { input: "" })).bytes,
  );
}

export async function observeIndex(repo: Repo, signal: AbortSignal) {
  const { head, reftable } = await readHeadAndRefFormat(repo.rootPath, signal);
  const base = head.oid ?? (await emptyTree(repo.rootPath, signal));
  const changed = createHash("sha256");

  let header = true;
  let hasConflicts = false;
  let hasStagedChanges = false;

  const reader = new NulRecords((record) => {
    // --no-renames yields one header and one raw pathname per change.
    if (header) {
      if (record.at(-1) === 85) {
        hasConflicts = true;
      } else {
        hasStagedChanges = true;
      }
    }

    header = !header;
  });

  await gitRead(
    repo.rootPath,
    ["diff", "--cached", "--raw", "-z", "--no-abbrev", "--no-renames", ...diffOptions, base, "--"],
    signal,
    {
      onData: (chunk) => {
        changed.update(chunk);
        reader.data(chunk);
      },
    },
  );

  reader.end();
  if (!header) {
    throw new AppError("io_error", "Git index diff is incomplete");
  }

  const unmerged = hasConflicts
    ? await gitHash(repo.rootPath, ["ls-files", "--unmerged", "-z"], signal)
    : null;

  return {
    head,
    reftable,
    hasConflicts,
    hasStagedChanges,
    token: createHash("sha256")
      .update(JSON.stringify([repo.id, head, changed.digest("hex"), unmerged]))
      .digest("hex"),
  };
}
