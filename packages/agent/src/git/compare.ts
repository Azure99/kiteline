import {
  AppError,
  limits,
  type GitComparison,
  type GitComparisonBase,
  type GitEndpoint,
  type HeadIdentity,
  type Repo,
} from "@kiteline/shared/protocol";
import { agentLimits } from "../limits.js";
import { commandLine, GitRecords, utf8 } from "./format.js";
import { resolveCommitOid } from "./history.js";
import { headIdentity } from "./observe.js";
import { gitRead } from "./process.js";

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

const defaultBranchNames = ["main", "master"] as const;

type DefaultBranchName = (typeof defaultBranchNames)[number];

type NamedBranches = Partial<Record<DefaultBranchName, ComparisonBranch>>;

interface DefaultBranches {
  originHead?: ComparisonBranch;
  origin: NamedBranches;
  otherHead?: RemoteBranch;
  other: Partial<Record<DefaultBranchName, RemoteBranch>>;
  local: NamedBranches;
}

type ComparisonMenu = Pick<
  GitComparison,
  "bases" | "basesTruncated" | "defaultBaseRef" | "baseRef"
>;

const localPrefix: string = "refs/heads/";
const remotePrefix: string = "refs/remotes/";
const referenceFormat: string = "--format=%(refname)%00%(objectname)%00%(symref)";

function parseComparisonCandidate(record: string): ComparisonCandidate | undefined {
  const [ref, oid, symbolicTarget]: string[] = record.split("\0");

  if (ref === undefined || oid === undefined || symbolicTarget === undefined) {
    throw new AppError("io_error", "Git comparison reference is incomplete");
  }

  const target: string = symbolicTarget || ref;

  if (!target.startsWith(localPrefix) && !target.startsWith(remotePrefix)) {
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
    tipRef,
  }: {
    defaultBaseRef?: string;
    baseRef?: string;
    tipRef?: string;
  }): ComparisonMenu {
    // The reference menu has a separate byte limit from the enclosing RPC.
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

    if (tipRef) {
      ordered.add(tipRef);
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
  remoteCandidates: Map<string, NamedBranches>,
): void {
  const separator: number = branch.ref.lastIndexOf("/");
  const lastComponent: string = branch.ref.slice(separator + 1);
  const name = defaultBranchNames.find((candidate) => candidate === lastComponent);

  if (!name) {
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

  const candidates: NamedBranches = remoteCandidates.get(remote) ?? {};

  candidates[name] = branch;
  remoteCandidates.set(remote, candidates);
}

async function readConfiguredDefaults(
  repo: Repo,
  signal: AbortSignal,
  candidates: ReadonlyMap<string, NamedBranches>,
  defaults: DefaultBranches,
): Promise<void> {
  // Match the entire remote name. Both remote and branch names can contain slashes.
  const remotes = new GitRecords("\n", (record: Buffer): void => {
    const remote: string = utf8(record);
    const branches: NamedBranches | undefined = candidates.get(remote);

    if (!branches) {
      return;
    }

    if (remote === "origin") {
      defaults.origin = branches;

      return;
    }

    for (const name of defaultBranchNames) {
      const branch = branches[name];

      if (branch) {
        defaults.other[name] = earlierRemoteBranch(defaults.other[name], { remote, branch });
      }
    }
  });

  await gitRead(repo.rootPath, ["remote"], signal, { onData: remotes.data });
  remotes.end();
}

async function readComparisonBranches(
  repo: Repo,
  selected: { baseRef?: string; tipRef?: string },
  signal: AbortSignal,
): Promise<{
  head: HeadIdentity;
  menu: ComparisonMenuBuilder;
  defaultBase?: ComparisonBranch;
  baseOid?: string;
  tipOid?: string;
}> {
  const head = await headIdentity(repo.rootPath, signal);
  const menu: ComparisonMenuBuilder = new ComparisonMenuBuilder();
  const defaults: DefaultBranches = { origin: {}, other: {}, local: {} };
  const remoteCandidates = new Map<string, NamedBranches>();
  let baseOid: string | undefined;
  let tipOid: string | undefined;

  const refs = new GitRecords("\n", (record: Buffer): void => {
    const candidate: ComparisonCandidate | undefined = parseComparisonCandidate(utf8(record));

    if (!candidate) {
      return;
    }

    if (candidate.kind === "remoteHead") {
      collectRemoteHead(candidate, defaults);

      return;
    }

    menu.collect(candidate);
    if (candidate.kind === "overlong") {
      return;
    }

    const { ref, oid } = candidate.branch;

    if (ref === selected.baseRef) {
      baseOid = oid;
    }

    if (ref === selected.tipRef) {
      tipOid = oid;
    }

    if (!defaults.originHead && ref !== head.symbolicRef) {
      collectNamedDefaults(candidate.branch, defaults, remoteCandidates);
    }
  });

  // Resolve symbolic heads first so we only query remote configuration if it can affect the default.
  await gitRead(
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
    { onData: refs.data },
  );

  refs.end();
  if (remoteCandidates.size) {
    await readConfiguredDefaults(repo, signal, remoteCandidates, defaults);
  }

  return { head, menu, defaultBase: defaultComparisonBase(defaults), baseOid, tipOid };
}

export async function compare({
  repo,
  base,
  tip,
  signal,
}: {
  repo: Repo;
  base?: GitEndpoint;
  tip?: GitEndpoint;
  signal: AbortSignal;
}): Promise<GitComparison> {
  const baseRef: string | undefined = base && "ref" in base ? base.ref : undefined;
  const tipRef: string | undefined = tip && "ref" in tip ? tip.ref : undefined;
  const branches = await readComparisonBranches(repo, { baseRef, tipRef }, signal);
  const { head, menu, defaultBase } = branches;
  const selected: string | undefined = base ? baseRef : defaultBase?.ref;
  let { baseOid, tipOid } = branches;

  if (!base) {
    baseOid = defaultBase?.oid;
  } else if ("oid" in base) {
    baseOid = await resolveCommitOid(repo, base.oid, signal);
  } else if (!baseOid) {
    throw unavailableComparisonBranch();
  }

  if (tip && "oid" in tip) {
    tipOid = await resolveCommitOid(repo, tip.oid, signal);
  } else if (tip && !tipOid) {
    throw unavailableComparisonBranch();
  }

  const result: GitComparison = {
    ...menu.build({ defaultBaseRef: defaultBase?.ref, baseRef: selected, tipRef }),
    headOid: head.oid ?? undefined,
    baseOid,
    tipOid,
  };

  const target = tipOid ?? head.oid;

  if (baseOid && target) {
    const mergeBase = await gitRead(repo.rootPath, ["merge-base", baseOid, target], signal, {
      allowedCodes: [0, 1],
    });

    if (mergeBase.code === 0) {
      result.mergeBaseOid = commandLine(mergeBase.bytes);
    }
  }

  return result;
}
