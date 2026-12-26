import type { HeadIdentity } from "@kiteline/shared/protocol";
import { gitRead } from "./process.js";
import { commandLine } from "./format.js";

export const diffOptions = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--relative=",
  "--ignore-submodules=none",
];

export async function readSymbolicRef(root: string, signal: AbortSignal): Promise<string | null> {
  const ref = await gitRead(root, ["symbolic-ref", "--quiet", "HEAD"], signal, {
    allowedCodes: [0, 1],
  });

  return ref.code === 0 ? commandLine(ref.bytes) : null;
}

export async function readHeadAndRefFormat(
  root: string,
  signal: AbortSignal,
): Promise<{ head: HeadIdentity; reftable: boolean }> {
  const symbolicRef = await readSymbolicRef(root, signal);

  // --revs-only suppresses the unknown option on Git versions that predate reftable.
  const commit = await gitRead(
    root,
    ["rev-parse", "--revs-only", "--show-ref-format", "--verify", "--quiet", "HEAD"],
    signal,
    { allowedCodes: [0, 1] },
  );

  const lines = commandLine(commit.bytes).split("\n");
  const oid = commit.code === 0 ? lines.at(-1)! : null;

  const head: HeadIdentity = { symbolicRef, oid };

  return { head, reftable: lines.includes("reftable") };
}

export async function headIdentity(root: string, signal: AbortSignal): Promise<HeadIdentity> {
  return (await readHeadAndRefFormat(root, signal)).head;
}

export async function emptyTree(root: string, signal: AbortSignal): Promise<string> {
  // Use this repository's object format without writing the tree.
  return commandLine(
    (await gitRead(root, ["hash-object", "-t", "tree", "--stdin"], signal, { input: "" })).bytes,
  );
}
