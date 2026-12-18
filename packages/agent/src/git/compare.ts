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

type ComparisonMenu = Pick<GitComparison, "bases" | "defaultBaseRef" | "baseRef">;

interface ComparisonSelection {
  head: HeadIdentity;
  menu: ComparisonMenu;
  base?: ComparisonRef;
}

const comparisonEnvelopeReserveBytes = 256;
const defaultBranchNames: readonly string[] = ["main", "master"];

async function readComparisonRefs(repo: Repo, signal: AbortSignal): Promise<ComparisonRef[]> {
  const output = await gitRead(
    repo.rootPath,
    [
      "for-each-ref",
      "--color=never",
      "--format=%(refname)%00%(objectname)%00%(symref)%00",
      "--",
      "refs/heads/",
      "refs/remotes/",
    ],
    signal,
  );

  const refs: ComparisonRef[] = [];

  for (const record of utf8(output.bytes).split("\0\n").slice(0, -1)) {
    const [ref, oid, symbolicTarget] = record.split("\0");

    if (ref === undefined || oid === undefined || symbolicTarget === undefined) {
      throw new AppError("io_error", "Git comparison reference is incomplete");
    }

    const prefix = ref.startsWith("refs/heads/") ? "refs/heads/" : "refs/remotes/";

    refs.push({ ref, name: ref.slice(prefix.length), oid, symbolicTarget });
  }

  return refs;
}

async function readDefaultComparisonBase(
  repo: Repo,
  refs: ComparisonRef[],
  candidates: ComparisonRef[],
  signal: AbortSignal,
): Promise<string | undefined> {
  const candidateRefs = new Set(
    candidates.map((candidate: ComparisonRef): string => candidate.ref),
  );

  const remoteHeadTargets = new Map<string, string>();

  for (const item of refs) {
    if (!item.ref.startsWith("refs/remotes/") || !item.ref.endsWith("/HEAD")) {
      continue;
    }

    const remoteName = item.ref.slice("refs/remotes/".length, -"/HEAD".length);

    remoteHeadTargets.set(remoteName, item.symbolicTarget);
  }

  const originHeadRef = remoteHeadTargets.get("origin");

  if (originHeadRef !== undefined && candidateRefs.has(originHeadRef)) {
    return originHeadRef;
  }

  const remoteOutput = await gitRead(repo.rootPath, ["remote"], signal);

  const remoteNames = commandLine(remoteOutput.bytes)
    .split("\n")
    .filter((name: string): boolean => name.length > 0)
    .sort();

  if (remoteNames.includes("origin")) {
    for (const name of defaultBranchNames) {
      const ref = `refs/remotes/origin/${name}`;

      if (candidateRefs.has(ref)) {
        return ref;
      }
    }
  }

  for (const remoteName of [...remoteHeadTargets.keys()].sort()) {
    if (remoteName === "origin") {
      continue;
    }

    const ref = remoteHeadTargets.get(remoteName);

    if (ref !== undefined && candidateRefs.has(ref)) {
      return ref;
    }
  }

  for (const name of defaultBranchNames) {
    for (const remoteName of remoteNames) {
      if (remoteName === "origin") {
        continue;
      }

      const ref = `refs/remotes/${remoteName}/${name}`;

      if (candidateRefs.has(ref)) {
        return ref;
      }
    }
  }

  for (const name of defaultBranchNames) {
    const ref = `refs/heads/${name}`;

    if (candidateRefs.has(ref)) {
      return ref;
    }
  }

  return undefined;
}

async function readComparisonSelection(
  repo: Repo,
  selectedBaseRef: string | undefined,
  signal: AbortSignal,
): Promise<ComparisonSelection> {
  const head = await headIdentity(repo.rootPath, signal);
  const refs = await readComparisonRefs(repo, signal);

  const candidates = refs.filter((item: ComparisonRef): boolean => {
    if (item.ref === head.symbolicRef) {
      return false;
    }

    return !item.symbolicTarget;
  });

  const defaultBaseRef = await readDefaultComparisonBase(repo, refs, candidates, signal);
  const baseRef = selectedBaseRef ?? defaultBaseRef;

  const menu: ComparisonMenu = {
    bases: candidates.map(({ ref, name }: ComparisonRef): GitComparisonBase => ({ ref, name })),
    defaultBaseRef,
    baseRef,
  };

  const envelopeBytes =
    Buffer.byteLength(JSON.stringify({ ...menu, files: [] })) + comparisonEnvelopeReserveBytes;

  if (envelopeBytes > agentLimits.resultBytes) {
    throw new AppError("limit_exceeded", "Comparison branch list exceeds the size limit");
  }

  if (baseRef === undefined) {
    return { head, menu };
  }

  const base = candidates.find((item: ComparisonRef): boolean => item.ref === baseRef);

  if (!base) {
    throw new AppError("invalid_argument", "Select an available comparison branch");
  }

  return { head, menu, base };
}

async function readMergeBaseOid(
  repo: Repo,
  head: HeadIdentity,
  baseOid: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (head.oid === null) {
    return undefined;
  }

  const mergeBase = await gitRead(repo.rootPath, ["merge-base", head.oid, baseOid], signal, {
    allowedCodes: [0, 1],
  });

  if (mergeBase.code === 0) {
    return commandLine(mergeBase.bytes);
  }

  return undefined;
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
  baseRef: selectedBaseRef,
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
  const { head, menu, base } = await readComparisonSelection(repo, selectedBaseRef, signal);

  const result: GitComparison = {
    ...menu,
    files: [],
  };

  if (base !== undefined) {
    result.mergeBaseOid = await readMergeBaseOid(repo, head, base.oid, signal);
  }

  if (result.mergeBaseOid === undefined) {
    if (expectedListToken !== undefined) {
      throw new AppError("conflict", "Comparison list has changed; read again from the first page");
    }

    return result;
  }

  const hash = createHash("sha256").update(
    JSON.stringify([repo.id, head, result.baseRef, base?.oid, result.mergeBaseOid]),
  );

  // Include the full base menu in every page's envelope, with space for the token and offset.
  const pageEnvelopeBytes =
    Buffer.byteLength(JSON.stringify(result)) + comparisonEnvelopeReserveBytes;

  let pageBytes = pageEnvelopeBytes;
  let count = 0;
  let full = false;

  const addFile = (file: GitComparisonFile): void => {
    const size = Buffer.byteLength(JSON.stringify(file)) + 1;

    if (size + pageEnvelopeBytes > agentLimits.resultBytes) {
      throw new AppError("limit_exceeded", "A comparison file entry exceeds the size limit");
    }

    if (count++ < offset || full) {
      return;
    }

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
  if (expectedListToken !== undefined && result.listToken !== expectedListToken) {
    throw new AppError("conflict", "Comparison list has changed; read again from the first page");
  }

  const nextOffset = offset + result.files.length;

  if (nextOffset < count) {
    result.nextOffset = nextOffset;
  }

  return result;
}

export async function compareDiff(
  repo: Repo,
  baseRef: string,
  path: string,
  signal: AbortSignal,
): Promise<GitDiff> {
  path = relativePath(path);
  const { head, base } = await readComparisonSelection(repo, baseRef, signal);

  const mergeBaseOid =
    base === undefined ? undefined : await readMergeBaseOid(repo, head, base.oid, signal);

  if (mergeBaseOid === undefined) {
    throw new AppError("conflict", "Comparison branches have no common commit");
  }

  let change: RawChange | undefined;

  await readComparisonChanges(repo, mergeBaseOid, signal, (item: RawChange): void => {
    if (item.path === path) {
      change = item;
    }
  });

  if (change === undefined) {
    throw new AppError("conflict", "Selected change no longer applies; refresh", {
      reason: "change_unavailable",
    });
  }

  let binary = false;
  const paths = change.oldPath === undefined ? [path] : [change.oldPath, path];
  const args = ["diff", ...diffOptions, "--find-renames", mergeBaseOid];

  const statistics = numstatReader((item, isBinary): void => {
    if (item.path === path) {
      binary = isBinary;
    }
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
