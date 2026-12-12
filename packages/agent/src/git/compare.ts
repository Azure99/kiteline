import { createHash, type Hash } from "node:crypto";
import {
  AppError,
  type DiffSummary,
  type GitComparison,
  type GitComparisonBase,
  type GitComparisonFile,
  type GitDiff,
  type HeadIdentity,
  type Repo,
} from "@kiteline/shared/protocol";
import { relativePath } from "../files/paths.js";
import { agentLimits } from "../limits.js";
import { boundedDiff, numstatReader, rawReader, selectedPatch, type RawChange } from "./diff.js";
import { commandLine, gitPath, literalPathspec, NulRecords, utf8 } from "./format.js";
import { diffOptions, headIdentity } from "./observe.js";
import { gitRead } from "./process.js";

interface ComparisonRef extends GitComparisonBase {
  oid: string;
  symbolicTarget: string;
}
interface ComparisonContext {
  result: GitComparison;
  head: HeadIdentity;
  baseOid?: string;
}
const comparisonEnvelopeReserveBytes = 256;
const defaultBranchNames: readonly string[] = ["main", "master"];

async function readComparisonContext(
  repo: Repo,
  selectedBaseRef: string | undefined,
  signal: AbortSignal,
): Promise<ComparisonContext> {
  const head = await headIdentity(repo.rootPath, signal);
  const output = await gitRead(
    repo.rootPath,
    [
      "for-each-ref",
      "--color=never",
      "--format=%(refname)%00%(objectname)%00%(symref)%00",
      "refs/heads/",
      "refs/remotes/",
    ],
    signal,
  );
  const refs: ComparisonRef[] = [];
  for (const record of utf8(output.bytes).split("\0\n").slice(0, -1)) {
    const [ref, oid, symbolicTarget] = record.split("\0");
    if (ref === undefined || oid === undefined || symbolicTarget === undefined)
      throw new AppError("io_error", "Git comparison reference is incomplete");
    const prefix = ref.startsWith("refs/heads/") ? "refs/heads/" : "refs/remotes/";
    refs.push({ ref, name: ref.slice(prefix.length), oid, symbolicTarget });
  }
  const candidates = refs.filter((item) => item.ref !== head.symbolicRef && !item.symbolicTarget);
  const candidateRefs = new Set(
    candidates.map((candidate: ComparisonRef): string => candidate.ref),
  );
  const remoteHeadTargets = new Map<string, string>();
  for (const item of refs) {
    if (!item.ref.startsWith("refs/remotes/") || !item.ref.endsWith("/HEAD")) continue;
    const remoteName = item.ref.slice("refs/remotes/".length, -"/HEAD".length);
    remoteHeadTargets.set(remoteName, item.symbolicTarget);
  }
  let defaultBaseRef: string | undefined = remoteHeadTargets.get("origin");
  if (defaultBaseRef !== undefined && !candidateRefs.has(defaultBaseRef))
    defaultBaseRef = undefined;
  if (defaultBaseRef === undefined) {
    const remoteOutput = await gitRead(repo.rootPath, ["remote"], signal);
    const remoteNames = commandLine(remoteOutput.bytes)
      .split("\n")
      .filter((name: string): boolean => name.length > 0)
      .sort();
    const preferredBaseRefs: (string | undefined)[] = [];
    if (remoteNames.includes("origin")) {
      for (const name of defaultBranchNames) preferredBaseRefs.push(`refs/remotes/origin/${name}`);
    }
    for (const remoteName of [...remoteHeadTargets.keys()].sort()) {
      if (remoteName === "origin") continue;
      preferredBaseRefs.push(remoteHeadTargets.get(remoteName));
    }
    for (const name of defaultBranchNames) {
      for (const remoteName of remoteNames) {
        if (remoteName === "origin") continue;
        preferredBaseRefs.push(`refs/remotes/${remoteName}/${name}`);
      }
    }
    for (const name of defaultBranchNames) {
      preferredBaseRefs.push(`refs/heads/${name}`);
    }
    defaultBaseRef = preferredBaseRefs.find(
      (ref: string | undefined): ref is string => ref !== undefined && candidateRefs.has(ref),
    );
  }
  const baseRef = selectedBaseRef ?? defaultBaseRef;
  const result: GitComparison = {
    bases: candidates.map(({ ref, name }) => ({ ref, name })),
    defaultBaseRef,
    baseRef,
    files: [],
  };
  if (
    Buffer.byteLength(JSON.stringify(result)) + comparisonEnvelopeReserveBytes >
    agentLimits.resultBytes
  )
    throw new AppError("limit_exceeded", "Comparison branch list exceeds the size limit");
  if (baseRef === undefined) return { result, head };
  const base = candidates.find((item) => item.ref === baseRef);
  if (!base) throw new AppError("invalid_argument", "Select an available comparison branch");
  if (head.oid === null) return { result, head, baseOid: base.oid };
  const mergeBase = await gitRead(repo.rootPath, ["merge-base", head.oid, base.oid], signal, {
    allowedCodes: [0, 1],
  });
  if (mergeBase.code === 0) result.mergeBaseOid = commandLine(mergeBase.bytes);
  return { result, head, baseOid: base.oid };
}

async function readComparisonChanges(
  repo: Repo,
  mergeBaseOid: string,
  signal: AbortSignal,
  each: (change: RawChange) => void,
  hash?: Hash,
): Promise<void> {
  const reader = rawReader(each);
  await gitRead(
    repo.rootPath,
    ["diff", ...diffOptions, "--find-renames", "--raw", "--no-abbrev", "-z", mergeBaseOid, "--"],
    signal,
    {
      onData: (chunk: Buffer): void => {
        hash?.update(chunk);
        reader.data(chunk);
      },
    },
  );
  reader.end();
}

export async function compare({
  repo,
  baseRef,
  offset,
  expectedListToken,
  signal,
}: {
  repo: Repo;
  baseRef?: string;
  offset: number;
  expectedListToken?: string;
  signal: AbortSignal;
}): Promise<GitComparison> {
  const { result, head, baseOid } = await readComparisonContext(repo, baseRef, signal);
  if (result.mergeBaseOid === undefined) {
    if (expectedListToken !== undefined)
      throw new AppError("conflict", "Comparison list has changed; read again from the first page");
    return result;
  }
  const hash = createHash("sha256").update(
    JSON.stringify([repo.id, head, result.baseRef, baseOid, result.mergeBaseOid]),
  );
  // Include the full base menu in every page's envelope, with space for the token and offset.
  const envelopeBytes = Buffer.byteLength(JSON.stringify(result)) + comparisonEnvelopeReserveBytes;
  let pageBytes = envelopeBytes;
  let count = 0;
  let full = false;
  const addFile = (file: GitComparisonFile): void => {
    const size = Buffer.byteLength(JSON.stringify(file)) + 1;
    if (size + envelopeBytes > agentLimits.resultBytes)
      throw new AppError("limit_exceeded", "A comparison file entry exceeds the size limit");
    if (count++ < offset || full) return;
    if (
      result.files.length >= agentLimits.listPageEntries ||
      pageBytes + size > agentLimits.resultBytes
    ) {
      full = true;
      return;
    }
    result.files.push(file);
    pageBytes += size;
  };
  await readComparisonChanges(
    repo,
    result.mergeBaseOid,
    signal,
    (change: RawChange): void => {
      addFile({
        ...(change.path === undefined
          ? { pathError: change.pathError }
          : { path: change.path, oldPath: change.oldPath }),
        status: change.status,
      });
    },
    hash,
  );
  hash.update("\0untracked\0");
  const untracked = new NulRecords((path: Buffer): void => {
    addFile({ ...gitPath(path), status: "?" });
  });
  await gitRead(repo.rootPath, ["ls-files", "--others", "--exclude-standard", "-z"], signal, {
    onData: (chunk: Buffer): void => {
      hash.update(chunk);
      untracked.data(chunk);
    },
  });
  untracked.end();
  result.listToken = hash.digest("hex");
  if (expectedListToken !== undefined && result.listToken !== expectedListToken)
    throw new AppError("conflict", "Comparison list has changed; read again from the first page");
  const nextOffset = offset + result.files.length;
  if (nextOffset < count) result.nextOffset = nextOffset;
  if (Buffer.byteLength(JSON.stringify(result)) > agentLimits.resultBytes)
    throw new AppError("limit_exceeded", "Comparison branch list exceeds the size limit");
  return result;
}

export async function compareDiff(
  repo: Repo,
  baseRef: string,
  path: string,
  signal: AbortSignal,
): Promise<GitDiff> {
  path = relativePath(path);
  const { result } = await readComparisonContext(repo, baseRef, signal);
  if (result.mergeBaseOid === undefined)
    throw new AppError("conflict", "Comparison branches have no common commit");
  let change: RawChange | undefined;
  await readComparisonChanges(repo, result.mergeBaseOid, signal, (item: RawChange): void => {
    if (item.path === path) change = item;
  });
  if (change === undefined)
    throw new AppError("conflict", "Selected change no longer applies; refresh", {
      reason: "change_unavailable",
    });
  let binary = false;
  const paths = change.oldPath === undefined ? [path] : [change.oldPath, path];
  const args = ["diff", ...diffOptions, "--find-renames", result.mergeBaseOid];
  const statistics = numstatReader((item, isBinary): void => {
    if (item.path === path) binary = isBinary;
  });
  await gitRead(
    repo.rootPath,
    [...args, "--numstat", "-z", "--", ...paths.map(literalPathspec)],
    signal,
    { onData: statistics.data },
  );
  statistics.end();
  const summary: DiffSummary = {
    path,
    oldPath: change.oldPath,
    status: change.status,
    binary,
    ...(change.oldMode === "000000" ? {} : { oldMode: change.oldMode }),
    ...(change.newMode === "000000" ? {} : { newMode: change.newMode }),
  };
  const patch = await selectedPatch(repo, args, paths, signal);
  return boundedDiff(patch.text, summary, patch.truncated);
}
