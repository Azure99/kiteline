import { createHash, type Hash } from "node:crypto";
import {
  AppError,
  limits,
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
import { gitRead, readGitLineBatches } from "./process.js";

interface ComparisonBranch {
  ref: string;
  oid: string;
}

type ComparisonCandidate =
  | { kind: "branch"; branch: ComparisonBranch }
  | ({ kind: "remoteHead" } & RemoteBranch)
  | { kind: "overlong" };

interface RemoteBranch {
  remote: string;
  branch: ComparisonBranch;
}

type DefaultBranchName = "main" | "master";

interface RemoteDefaultCandidate extends RemoteBranch {
  name: DefaultBranchName;
}

interface DefaultBranches {
  originHead?: ComparisonBranch;
  origin: Partial<Record<DefaultBranchName, ComparisonBranch>>;
  otherHead?: RemoteBranch;
  other: Partial<Record<DefaultBranchName, RemoteBranch>>;
  local: Partial<Record<DefaultBranchName, ComparisonBranch>>;
}

type ComparisonMenu = Pick<
  GitComparison,
  "bases" | "basesTruncated" | "defaultBaseRef" | "baseRef"
>;

interface ComparisonSelection {
  head: HeadIdentity;
  menu: ComparisonMenu;
  base?: ComparisonBranch;
}

const comparisonEnvelopeReserveBytes = 256;
const localPrefix: string = "refs/heads/";
const remotePrefix: string = "refs/remotes/";
const referenceFormat: string = "--format=%(refname)%00%(objectname)%00%(symref)";

function isComparisonBranchName(ref: string, head: HeadIdentity): boolean {
  if (ref === head.symbolicRef) {
    return false;
  }

  return ref.startsWith(localPrefix) || ref.startsWith(remotePrefix);
}

function parseComparisonCandidate(
  record: string,
  head: HeadIdentity,
): ComparisonCandidate | undefined {
  const [ref, oid, symbolicTarget]: string[] = record.split("\0");

  if (ref === undefined || oid === undefined || symbolicTarget === undefined) {
    throw new AppError("io_error", "Git comparison reference is incomplete");
  }

  const target: string = symbolicTarget || ref;

  if (!isComparisonBranchName(target, head)) {
    return undefined;
  }

  if (target.length > limits.stringLength) {
    return { kind: "overlong" };
  }

  const branch: ComparisonBranch = { ref: target, oid };

  if (!symbolicTarget) {
    return { kind: "branch", branch };
  }

  if (ref.startsWith(remotePrefix) && ref.endsWith("/HEAD")) {
    const remote: string = ref.slice(remotePrefix.length, -"/HEAD".length);

    return { kind: "remoteHead", remote, branch };
  }

  return undefined;
}

function unavailableComparisonBranch(): AppError {
  return new AppError("invalid_argument", "Select an available comparison branch");
}

function comparisonBase(ref: string): GitComparisonBase {
  const prefix: string = ref.startsWith(localPrefix) ? localPrefix : remotePrefix;

  return { ref, name: ref.slice(prefix.length) };
}

class ComparisonMenuBuilder {
  private readonly refs: string[] = [];
  private truncated: boolean = false;

  collect(candidate: Exclude<ComparisonCandidate, { kind: "remoteHead" }>): void {
    if (candidate.kind === "overlong" || this.refs.length === agentLimits.listPageEntries) {
      this.truncated = true;

      return;
    }

    this.refs.push(candidate.branch.ref);
  }

  build({
    defaultBaseRef,
    baseRef,
  }: Pick<ComparisonMenu, "defaultBaseRef" | "baseRef">): ComparisonMenu {
    // Reserve half the result for file entries and pagination.
    const byteLimit: number = agentLimits.resultBytes / 2;

    const menu: ComparisonMenu = {
      bases: this.refs.map(comparisonBase),
      defaultBaseRef,
      baseRef,
      basesTruncated: this.truncated,
    };

    if (!this.truncated && Buffer.byteLength(JSON.stringify(menu)) <= byteLimit) {
      return menu;
    }

    const ordered: Set<string> = new Set();

    if (defaultBaseRef) {
      ordered.add(defaultBaseRef);
    }

    if (baseRef) {
      ordered.add(baseRef);
    }

    for (const ref of this.refs) {
      ordered.add(ref);
    }

    menu.bases = [];
    menu.basesTruncated = true;

    // Reserve space for separators even on a full page.
    let remaining: number =
      byteLimit - Buffer.byteLength(JSON.stringify(menu)) - agentLimits.listPageEntries;

    for (const ref of ordered) {
      const base: GitComparisonBase = comparisonBase(ref);

      remaining -= Buffer.byteLength(JSON.stringify(base));
      if (menu.bases.length === agentLimits.listPageEntries || remaining < 0) {
        break;
      }

      menu.bases.push(base);
    }

    return menu;
  }
}

interface RemoteName {
  name: string;
  bytes: Buffer;
}

async function* readRemoteNames(repo: Repo, signal: AbortSignal): AsyncGenerator<RemoteName, void> {
  for await (const lines of readGitLineBatches(repo.rootPath, ["remote"], signal)) {
    for (const bytes of lines) {
      yield { name: utf8(bytes), bytes };
    }
  }
}

class ConfiguredRemotes {
  private readonly names: AsyncGenerator<RemoteName, void>;
  private readonly prefixLengths: number[] = [];
  private previousTrackingName: string = "";
  private nextName?: IteratorResult<RemoteName, void>;

  constructor(repo: Repo, signal: AbortSignal) {
    this.names = readRemoteNames(repo, signal);
  }

  async readAndCollectDefaults(
    candidates: readonly RemoteDefaultCandidate[],
    defaults: DefaultBranches,
  ): Promise<void> {
    this.nextName ??= await this.names.next();

    for (const { branch, remote, name } of candidates) {
      const trackingName: string = branch.ref.slice(remotePrefix.length);

      // The stack holds configured prefixes of the previous tracking name, shortest first.
      // In Git's byte order, once a path leaves a prefix, no later path can match it.
      while (this.prefixLengths.length > 0) {
        const prefix: string = this.previousTrackingName.slice(0, this.prefixLengths.at(-1));

        if (trackingName.startsWith(prefix)) {
          break;
        }

        this.prefixLengths.pop();
      }

      this.previousTrackingName = trackingName;

      if (!this.nextName.done) {
        const key: Buffer = Buffer.from(trackingName);

        while (!this.nextName.done && this.nextName.value.bytes.compare(key) < 0) {
          const configured: string = this.nextName.value.name;

          if (trackingName.startsWith(configured)) {
            this.prefixLengths.push(configured.length);
          }

          this.nextName = await this.names.next();
        }
      }

      // Longer prefixes can only extend partway into /main or /master.
      const match: number | undefined = this.prefixLengths.findLast(
        (length: number): boolean => length <= remote.length,
      );

      if (match !== remote.length) {
        continue;
      }

      if (remote === "origin") {
        defaults.origin[name] = branch;
      } else {
        defaults.other[name] = earlierRemoteBranch(defaults.other[name], { remote, branch });
      }
    }
  }

  async finishReading(): Promise<void> {
    // If configuration was needed, surface decoding and command failures even past the last match.
    while (this.nextName && !this.nextName.done) {
      this.nextName = await this.names.next();
    }
  }

  async close(): Promise<void> {
    await this.names.return();
  }
}

function earlierRemoteBranch(
  previous: RemoteBranch | undefined,
  candidate: RemoteBranch,
): RemoteBranch {
  return !previous || candidate.remote < previous.remote ? candidate : previous;
}

function defaultComparisonBase(branches: DefaultBranches): ComparisonBranch | undefined {
  return (
    branches.originHead ??
    branches.origin.main ??
    branches.origin.master ??
    branches.otherHead?.branch ??
    branches.other.main?.branch ??
    branches.other.master?.branch ??
    branches.local.main ??
    branches.local.master
  );
}

function collectRemoteHead(candidate: RemoteBranch, defaults: DefaultBranches): void {
  if (candidate.remote === "origin") {
    defaults.originHead = candidate.branch;
  } else {
    defaults.otherHead = earlierRemoteBranch(defaults.otherHead, candidate);
  }
}

function collectNamedDefaults(
  branch: ComparisonBranch,
  defaults: DefaultBranches,
  remoteCandidates: RemoteDefaultCandidate[],
): void {
  const separator: number = branch.ref.lastIndexOf("/");
  const name: string = branch.ref.slice(separator + 1);

  if (name !== "main" && name !== "master") {
    return;
  }

  if (branch.ref === localPrefix + name) {
    defaults.local[name] = branch;

    return;
  }

  if (!branch.ref.startsWith(remotePrefix) || separator < remotePrefix.length) {
    return;
  }

  const remote: string = branch.ref.slice(remotePrefix.length, separator);

  if (defaults.otherHead && remote !== "origin") {
    return;
  }

  remoteCandidates.push({ branch, remote, name });
}

async function readComparisonSelection(
  repo: Repo,
  selectedBaseRef: string | undefined,
  signal: AbortSignal,
): Promise<ComparisonSelection> {
  const head: HeadIdentity = await headIdentity(repo.rootPath, signal);
  const menu: ComparisonMenuBuilder = new ComparisonMenuBuilder();
  const defaults: DefaultBranches = { origin: {}, other: {}, local: {} };
  const remotes: ConfiguredRemotes = new ConfiguredRemotes(repo, signal);
  let selected: ComparisonBranch | undefined;

  // Resolve all symbolic heads before deciding whether any branch needs a configured remote.
  const refs: AsyncGenerator<readonly Buffer[], void> = readGitLineBatches(
    repo.rootPath,
    [
      "for-each-ref",
      "--color=never",
      "--sort=refname",
      "--sort=-symref",
      referenceFormat,
      "--",
      localPrefix,
      remotePrefix,
    ],
    signal,
  );

  try {
    for await (const records of refs) {
      const remoteCandidates: RemoteDefaultCandidate[] = [];

      for (const record of records) {
        const candidate: ComparisonCandidate | undefined = parseComparisonCandidate(
          utf8(record),
          head,
        );

        if (!candidate) {
          continue;
        }

        if (candidate.kind === "remoteHead") {
          collectRemoteHead(candidate, defaults);

          continue;
        }

        menu.collect(candidate);

        if (candidate.kind === "overlong") {
          continue;
        }

        if (candidate.branch.ref === selectedBaseRef) {
          selected = candidate.branch;
        }

        if (!defaults.originHead) {
          collectNamedDefaults(candidate.branch, defaults, remoteCandidates);
        }
      }

      if (remoteCandidates.length) {
        await remotes.readAndCollectDefaults(remoteCandidates, defaults);
      }
    }

    await remotes.finishReading();
  } finally {
    await remotes.close();
  }

  if (selectedBaseRef !== undefined && !selected) {
    throw unavailableComparisonBranch();
  }

  const defaultBase: ComparisonBranch | undefined = defaultComparisonBase(defaults);
  const base: ComparisonBranch | undefined = selected ?? defaultBase;

  return {
    head,
    menu: menu.build({ defaultBaseRef: defaultBase?.ref, baseRef: base?.ref }),
    base,
  };
}

async function readDiffBaseOid(
  repo: Repo,
  head: HeadIdentity,
  baseRef: string,
  signal: AbortSignal,
): Promise<string> {
  if (!isComparisonBranchName(baseRef, head)) {
    throw unavailableComparisonBranch();
  }

  const check: Awaited<ReturnType<typeof gitRead>> = await gitRead(
    repo.rootPath,
    ["check-ref-format", baseRef],
    signal,
    {
      allowedCodes: [0, 1],
    },
  );

  if (check.code !== 0) {
    throw unavailableComparisonBranch();
  }

  const output: Awaited<ReturnType<typeof gitRead>> = await gitRead(
    repo.rootPath,
    ["for-each-ref", "--color=never", "--count=1", referenceFormat, "--", baseRef],
    signal,
  );

  if (!output.bytes.length) {
    throw unavailableComparisonBranch();
  }

  // A prefix can match a child branch even if the requested branch has been deleted.
  const candidate: ComparisonCandidate | undefined = parseComparisonCandidate(
    commandLine(output.bytes),
    head,
  );

  if (candidate?.kind !== "branch" || candidate.branch.ref !== baseRef) {
    throw unavailableComparisonBranch();
  }

  return candidate.branch.oid;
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

  // Include the bounded base menu in every page's envelope, with space for the token and offset.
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
  const head: HeadIdentity = await headIdentity(repo.rootPath, signal);
  const baseOid: string = await readDiffBaseOid(repo, head, baseRef, signal);
  const mergeBaseOid: string | undefined = await readMergeBaseOid(repo, head, baseOid, signal);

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
