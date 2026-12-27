import { agentLimits } from "../limits.js";
import { createHash, hash } from "node:crypto";
import type { BigIntStats, Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import {
  AppError,
  isGitChangeOnSide,
  isUntracked,
  type GitEntry,
  type GitStatus,
  type GitType,
  type Repo,
} from "@kiteline/shared/protocol";
import { gitRead } from "./process.js";
import { gitPath, gitPathKey, NulRecords, utf8 } from "./format.js";
import { readHeadAndRefFormat } from "./observe.js";
import { readGitWriteState } from "./in-progress.js";

// Recheck the final envelope once change tokens, untracked types and operation are known.
const statusEnvelopeReserveBytes = 2048;
// Porcelain v2 ASCII fields before the pathname, including the record kind.
const porcelainHeaderFields = { "1": 8, "2": 9, u: 10 };

export function modeType(mode: string): GitType {
  if (mode === "000000") {
    return "absent";
  }

  if (mode === "160000") {
    return "gitlink";
  }

  if (mode === "120000") {
    return "symlink";
  }

  if (mode.startsWith("100")) {
    return "file";
  }

  if (mode === "040000") {
    return "directory";
  }

  return "other";
}

function porcelainFields(record: Buffer, count: number) {
  const header: string[] = [];
  let start = 0;

  for (let i = 0; i < count; i++) {
    const end = record.indexOf(32, start);

    if (end < 0) {
      throw new AppError("io_error", "Git status record is incomplete");
    }

    header.push(record.subarray(start, end).toString("ascii"));
    start = end + 1;
  }

  return { header, path: record.subarray(start) };
}

function untrackedType(info?: Stats | BigIntStats): GitType {
  if (!info) {
    return "absent";
  }

  if (info.isFile()) {
    return "file";
  }

  if (info.isSymbolicLink()) {
    return "symlink";
  }

  return info.isDirectory() ? "directory" : "other";
}

interface ChangeVersion {
  branch?: string;
  headOid?: string;
  index: string;
  head?: string;
  worktreeMode?: string;
}

export interface StatusChange {
  entry: GitEntry;
  version: ChangeVersion;
}

export function withChangeTokens(
  { entry, version }: StatusChange,
  untrackedInfo?: Stats | BigIntStats,
): GitEntry {
  if (entry.path === undefined) {
    return entry;
  }

  const { branch, headOid, index, head } = version;
  const types = isUntracked(entry) ? { worktree: untrackedType(untrackedInfo) } : entry.types;

  // A same-branch commit may leave a worktree change and its index version intact.
  const context = [branch, branch ? undefined : headOid, entry.path, index];
  let stageToken: string | undefined;
  let unstageToken: string | undefined;

  if (entry.conflict || isGitChangeOnSide(entry, "worktree")) {
    const status = entry.worktreeStatus;
    const source = /[RC]/.test(status) ? entry.oldPath : undefined;
    const worktree = [status, types.worktree, source, entry.submodule?.commitChanged];

    stageToken = hash("sha256", JSON.stringify([context, worktree]), "base64url");
  }

  if (entry.conflict || isGitChangeOnSide(entry, "staged")) {
    const status = entry.indexStatus;
    const source = /[RC]/.test(status) ? entry.oldPath : undefined;
    const staged = [status, source, entry.conflict ? headOid : head];

    unstageToken = hash("sha256", JSON.stringify([context, staged]), "base64url");
  }

  return { ...entry, types, stageToken, unstageToken };
}

export async function readStatus(
  repo: Repo,
  signal: AbortSignal,
  each: (entry: GitEntry, version: ChangeVersion) => void,
  options?: {
    onHeader?(header: string): void;
    onRaw?(data: Buffer): void;
    untrackedFiles?: "all" | "no";
  },
): Promise<Pick<ChangeVersion, "branch" | "headOid">> {
  let branch: string | undefined;
  let headOid: string | undefined;

  let pendingRename:
    | {
        entry: Omit<GitEntry, "path" | "oldPath" | "pathError">;
        targetPath: Buffer;
        version: ChangeVersion;
      }
    | undefined;

  const reader = new NulRecords((record) => {
    if (pendingRename) {
      const { entry, targetPath, version } = pendingRename;

      each({ ...entry, ...gitPath(targetPath, record) }, version);
      pendingRename = undefined;

      return;
    }

    const kind = String.fromCharCode(record[0] ?? 0);

    if (kind === "#") {
      const header = utf8(record);

      if (header.startsWith("# branch.head ")) {
        const value = header.slice("# branch.head ".length);

        if (value !== "(detached)") {
          branch = value;
        }
      } else if (header.startsWith("# branch.oid ")) {
        headOid = header.slice("# branch.oid ".length);
      }

      options?.onHeader?.(header);

      return;
    }

    if (kind === "?") {
      each(
        {
          ...gitPath(record.subarray(2)),
          types: { worktree: "other" },
          indexStatus: "?",
          worktreeStatus: "?",
          conflict: false,
        },
        { index: "?", branch, headOid },
      );

      return;
    }

    if (kind !== "1" && kind !== "2" && kind !== "u") {
      throw new AppError("io_error", "Unsupported Git status record");
    }

    const { header, path } = porcelainFields(record, porcelainHeaderFields[kind]);
    const [, statuses, submodule] = header;
    let types: GitEntry["types"];
    let index: string;
    let head: string | undefined;
    let diskMode: string;

    if (kind === "u") {
      const [, , , baseMode, oursMode, theirsMode, worktreeMode, baseOid, oursOid, theirsOid] =
        header;

      diskMode = worktreeMode!;
      index = `${statuses} ${baseMode} ${baseOid} ${oursMode} ${oursOid} ${theirsMode} ${theirsOid}`;

      types = {
        base: modeType(baseMode!),
        ours: modeType(oursMode!),
        theirs: modeType(theirsMode!),
        worktree: modeType(worktreeMode!),
      };
    } else {
      const [, , , headMode, indexMode, worktreeMode, headObject, indexObject] = header;

      diskMode = worktreeMode!;
      index = `${indexMode} ${indexObject}`;
      head = `${headMode} ${headObject}`;

      types = {
        head: modeType(headMode!),
        index: modeType(indexMode!),
        worktree: modeType(worktreeMode!),
      };
    }

    const entry: Omit<GitEntry, "path" | "oldPath" | "pathError"> = {
      indexStatus: statuses![0]!,
      worktreeStatus: statuses![1]!,
      conflict: kind === "u",
      types,
      ...(submodule![0] === "S"
        ? {
            submodule: {
              commitChanged: submodule![1] === "C",
              trackedDirty: submodule![2] === "M",
              untrackedDirty: submodule![3] === "U",
            },
          }
        : {}),
    };

    const version = { index, head, branch, headOid, worktreeMode: diskMode };

    // Unlike raw diff, porcelain gives the target before the rename source.
    if (kind === "2") {
      pendingRename = { entry, targetPath: path, version };
    } else {
      each({ ...entry, ...gitPath(path) }, version);
    }
  });

  await gitRead(
    repo.rootPath,
    [
      "status",
      "--porcelain=v2",
      "-z",
      "--branch",
      `--untracked-files=${options?.untrackedFiles ?? "all"}`,
      "--ignore-submodules=none",
    ],
    signal,
    {
      onData: (chunk) => {
        options?.onRaw?.(chunk);
        reader.data(chunk);
      },
    },
  );

  reader.end();
  if (pendingRename) {
    throw new AppError("io_error", "Git rename record is incomplete");
  }

  return { branch, headOid };
}

export interface IndexObservation
  extends Pick<GitStatus, "head" | "branch" | "hasConflicts" | "stagedCount"> {
  reftable: boolean;
  token: string;
}

export function indexChangeKey(entry: GitEntry, version: ChangeVersion): string | undefined {
  if (entry.conflict || isGitChangeOnSide(entry, "staged")) {
    return JSON.stringify([gitPathKey(entry), entry.indexStatus, version.index]);
  }
}

export async function observeIndex(
  repo: Repo,
  signal: AbortSignal,
  page?: {
    each(entry: GitEntry, version: ChangeVersion): void;
    onHeader(header: string): void;
    onRaw(data: Buffer): void;
  },
): Promise<IndexObservation> {
  const changed = createHash("sha256");
  let hasConflicts = false;
  let stagedCount = 0;

  // Derive the staged digest from the same Git records as the visible paths.
  const { branch, headOid } = await readStatus(
    repo,
    signal,
    (entry, version) => {
      page?.each(entry, version);
      const key = indexChangeKey(entry, version);

      if (key === undefined) {
        return;
      }

      changed.update(key);
      if (entry.conflict) {
        hasConflicts = true;
      } else {
        stagedCount++;
      }
    },
    page ?? { untrackedFiles: "no" },
  );

  const { head, reftable } = await readHeadAndRefFormat(repo.rootPath, signal);
  const branchName = head.symbolicRef?.replace(/^refs\/heads\//, "") ?? "(detached)";

  if (headOid !== (head.oid ?? "(initial)") || (branch ?? "(detached)") !== branchName) {
    throw new AppError("conflict", "HEAD changed while reading the Git status");
  }

  const token = hash("sha256", JSON.stringify([repo.id, head, changed.digest("hex")]), "hex");

  return { head, branch, reftable, hasConflicts, stagedCount, token };
}

export async function status(
  repo: Repo,
  offset: number,
  expectedListToken: string | undefined,
  signal: AbortSignal,
): Promise<GitStatus> {
  const page: StatusChange[] = [];
  const hash = createHash("sha256");
  let totalCount = 0;
  let bytes = statusEnvelopeReserveBytes;
  let full = false;

  let upstream: string | undefined;
  let ahead: number | undefined;
  let behind: number | undefined;

  const observation = await observeIndex(repo, signal, {
    each(entry, version) {
      const onPage = totalCount >= offset && !full;
      const size = Buffer.byteLength(JSON.stringify(entry)) + 1;

      if (size + statusEnvelopeReserveBytes > agentLimits.resultBytes) {
        throw new AppError("limit_exceeded", "A Git change exceeds the size limit");
      }

      totalCount++;
      if (!onPage) {
        return;
      }

      if (page.length >= agentLimits.listPageEntries || bytes + size > agentLimits.resultBytes) {
        full = true;

        return;
      }

      bytes += size;
      page.push({ entry, version });
    },
    onHeader(header) {
      if (header.startsWith("# branch.upstream ")) {
        upstream = header.slice(18);
      } else if (header.startsWith("# branch.ab ")) {
        const values = header.slice(12).split(" ");

        ahead = Number(values[0]!.slice(1));
        behind = Number(values[1]!.slice(1));
      }
    },
    onRaw(chunk) {
      hash.update(chunk);
    },
  });

  const entries: GitEntry[] = [];

  for (const change of page) {
    const { entry } = change;
    let info;

    if (isUntracked(entry) && entry.path !== undefined) {
      try {
        info = await lstat(join(repo.rootPath, entry.path));
      } catch (error) {
        // The path may vanish after Git lists it; any other lstat failure fails the whole page.
        const code = (error as NodeJS.ErrnoException).code;

        if (code !== "ENOENT" && code !== "ENOTDIR") {
          throw error;
        }
      }
    }

    entries.push(withChangeTokens(change, info));
  }

  const listToken = createHash("sha256")
    .update(JSON.stringify([repo.id, observation.token, hash.digest("hex")]))
    .digest("hex");

  if (expectedListToken !== undefined && expectedListToken !== listToken) {
    throw new AppError("conflict", "Git list has changed; refresh the current page");
  }

  const { operation, indexToken } = await readGitWriteState(repo, observation, signal);

  const { head, branch, stagedCount, hasConflicts } = observation;

  for (;;) {
    if (!entries.length && offset < totalCount) {
      throw new AppError(
        "limit_exceeded",
        "A Git change and repository information exceed the size limit",
      );
    }

    const nextOffset = offset + entries.length < totalCount ? offset + entries.length : undefined;

    const result: GitStatus = {
      head,
      branch,
      upstream,
      ahead,
      behind,
      entries,
      offset,
      nextOffset,
      totalCount,
      listToken,
      stagedCount,
      hasConflicts,
      indexToken,
      operation,
      truncated: nextOffset !== undefined,
    };

    let excess = Buffer.byteLength(JSON.stringify(result)) - agentLimits.resultBytes;

    if (excess <= 0 || !entries.length) {
      return result;
    }

    // Trim the excess before rechecking the whole page with its new continuation offset.
    while (excess > 0 && entries.length) {
      const removed = entries.pop();

      excess -= Buffer.byteLength(JSON.stringify(removed)) + 1;
    }
  }
}
