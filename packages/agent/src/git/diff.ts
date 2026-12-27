import { createHash, hash, type Hash } from "node:crypto";
import {
  AppError,
  isGitChangeOnSide,
  type DiffSummary,
  type GitDiff,
  type GitDiffFile,
  type GitDiffFiles,
  type GitDiffSource,
  type GitPath,
  type Repo,
} from "@kiteline/shared/protocol";
import { relativePath } from "../files/paths.js";
import { agentLimits } from "../limits.js";
import { checkUntrackedDiffFile } from "./changes.js";
import { gitPath, gitPathKey, leafPathspecs, NulRecords, renamePathspecs } from "./format.js";
import { resolveCommitOid, resolveCommitRange } from "./history.js";
import { diffOptions } from "./observe.js";
import { gitRead } from "./process.js";
import { indexChangeKey, readStatus } from "./status.js";

async function readDiffRevisions(
  repo: Repo,
  source: GitDiffSource,
  signal: AbortSignal,
): Promise<string[]> {
  switch (source.side) {
    case "staged":
      return ["--cached", "--diff-filter=u"];
    case "worktree":
      return [];
    case "commit": {
      const { base, commit } = await resolveCommitRange(
        repo,
        source.commitOid,
        source.parentOid,
        signal,
      );

      return [base, commit];
    }

    case "compare": {
      const base: string = await resolveCommitOid(repo, source.baseOid, signal);

      if (source.tipOid === undefined) {
        return [base];
      }

      const tipOid: string = await resolveCommitOid(repo, source.tipOid, signal);

      return [base, tipOid];
    }
  }
}

type Statistics = Pick<DiffSummary, "binary" | "additions" | "deletions">;

type RawMetadata = Pick<GitDiffFile, "status" | "oldMode" | "newMode">;

function rawMetadata(record: Buffer): RawMetadata {
  // --raw --no-abbrev emits modes and object names before the status and optional similarity.
  const [oldMode, newMode, oldOid, newOid, status] = record.toString("ascii").slice(1).split(" ");

  if (!oldMode || !newMode || !oldOid || !newOid || !status) {
    throw new AppError("io_error", "Git raw diff is incomplete");
  }

  return {
    status: status.charAt(0),
    oldMode: oldMode === "000000" ? undefined : oldMode,
    newMode: newMode === "000000" ? undefined : newMode,
  };
}

// Git emits the full --raw section first, then --numstat. Both use NUL-delimited
// source and target records for renames, even with tabs and line breaks in names.
function diffMetadataReader(
  onFile: (file: GitDiffFile) => void,
  onStatistics: (path: GitPath, stats: Statistics) => void,
): { data: (chunk: Buffer) => void; end(): void } {
  let pending: RawMetadata | Statistics | undefined;
  let needsSource: boolean = false;
  let source: Buffer | undefined;

  const records = new NulRecords((record: Buffer): void => {
    if (needsSource) {
      source = record;
      needsSource = false;

      return;
    }

    if (pending) {
      const path: GitPath = gitPath(record, source);

      if ("status" in pending) {
        onFile({ ...path, ...pending });
      } else {
        onStatistics(path, pending);
      }

      pending = undefined;
      source = undefined;

      return;
    }

    if (record[0] === ":".charCodeAt(0)) {
      pending = rawMetadata(record);
      needsSource = pending.status === "R";

      return;
    }

    const additionsEnd: number = record.indexOf("\t");
    const deletionsEnd: number = record.indexOf("\t", additionsEnd + 1);

    if (additionsEnd < 0 || deletionsEnd < 0) {
      throw new AppError("io_error", "Git numstat is incomplete");
    }

    const statistics: Statistics =
      record[0] === "-".charCodeAt(0)
        ? { binary: true }
        : {
            binary: false,
            additions: Number(record.subarray(0, additionsEnd)),
            deletions: Number(record.subarray(additionsEnd + 1, deletionsEnd)),
          };

    if (deletionsEnd + 1 === record.length) {
      pending = statistics;
      needsSource = true;
    } else {
      onStatistics(gitPath(record.subarray(deletionsEnd + 1)), statistics);
    }
  });

  return {
    data: records.data,
    end(): void {
      records.end();
      if (pending) {
        throw new AppError("io_error", "Git diff has an incomplete path");
      }
    },
  };
}

const metadataOptions = [...diffOptions, "--raw", "--no-abbrev", "--numstat", "-z"];
const pageEnvelopeReserveBytes: number = 512;

// Include the separator and the largest possible serialized numstat fields.
const statisticsReserveBytes: number = Buffer.byteLength(
  JSON.stringify({
    binary: false,
    additions: Number.MAX_SAFE_INTEGER,
    deletions: Number.MAX_SAFE_INTEGER,
  }),
);

// Do not ask Git to read the contents of every modified file on each save.
async function readUncommittedChanges(
  repo: Repo,
  side: "staged" | "worktree",
  signal: AbortSignal,
  collect: (file: GitDiffFile) => void,
  digest: Hash,
): Promise<void> {
  const { branch, headOid } = await readStatus(
    repo,
    signal,
    (entry, version): void => {
      if (side === "staged") {
        const key = indexChangeKey(entry, version);

        if (key !== undefined) {
          digest.update(key);
        }
      }

      if (!isGitChangeOnSide(entry, side)) {
        return;
      }

      const change: string = side === "staged" ? entry.indexStatus : entry.worktreeStatus;
      // A copy adds an independent file. Reading its source too would include unrelated edits.
      const status: string = change === "C" ? "A" : change;

      const oldPath: string | undefined = status === "R" ? entry.oldPath : undefined;

      const file: GitDiffFile =
        entry.path === undefined
          ? { pathError: entry.pathError, status }
          : { path: entry.path, oldPath, status };

      if (side === "worktree") {
        // Upstream tracking and HEAD do not participate in the index-to-disk comparison.
        digest.update(JSON.stringify([file, version.index, version.worktreeMode, entry.submodule]));
      }

      collect(file);
    },
    { untrackedFiles: side === "staged" ? "no" : "all" },
  );

  if (side === "staged") {
    digest.update(JSON.stringify([branch, headOid]));
  }
}

export async function readDiffFiles(
  repo: Repo,
  source: GitDiffSource,
  page: { offset: number; expectedListToken?: string },
  signal: AbortSignal,
): Promise<GitDiffFiles> {
  const { offset, expectedListToken } = page;
  const files: GitDiffFile[] = [];
  const digest = createHash("sha256").update(JSON.stringify([repo.id, source]));
  let totalCount: number = 0;
  let bytes: number = pageEnvelopeReserveBytes;

  const selected = new Map<string, GitDiffFile>();

  const readRecords = async (
    args: string[],
    records: { data: (chunk: Buffer) => void; end(): void },
  ): Promise<void> => {
    await gitRead(repo.rootPath, args, signal, {
      onData(chunk: Buffer): void {
        digest.update(chunk);
        records.data(chunk);
      },
    });

    records.end();
  };

  const collect = (file: GitDiffFile): void => {
    const size: number = Buffer.byteLength(JSON.stringify(file)) + statisticsReserveBytes;

    if (size + pageEnvelopeReserveBytes > agentLimits.resultBytes) {
      throw new AppError("limit_exceeded", "A diff file entry exceeds the size limit");
    }

    totalCount++;
    if (totalCount <= offset || files.length === agentLimits.listPageEntries) {
      return;
    }

    bytes += size;
    if (bytes <= agentLimits.resultBytes) {
      files.push(file);
      selected.set(gitPathKey(file), file);
    }
  };

  if (source.side === "worktree" || source.side === "staged") {
    await readUncommittedChanges(repo, source.side, signal, collect, digest);
  } else {
    const revisions: string[] = await readDiffRevisions(repo, source, signal);

    const reader = diffMetadataReader(collect, (path: GitPath, stats: Statistics): void => {
      const file = selected.get(gitPathKey(path));

      if (file) {
        Object.assign(file, stats);
      }
    });

    await readRecords(["diff", ...metadataOptions, "--find-renames", ...revisions, "--"], reader);

    if (source.side === "compare" && !source.tipOid) {
      const untracked = new NulRecords((path: Buffer): void => {
        collect({ ...gitPath(path), status: "?" });
      });

      digest.update("\0untracked\0");

      await readRecords(["ls-files", "--others", "--exclude-standard", "-z"], untracked);
    }
  }

  const listToken: string = digest.digest("hex");

  if (expectedListToken !== undefined && listToken !== expectedListToken) {
    throw new AppError("conflict", "Diff list has changed; read again from the first page");
  }

  const end: number = offset + files.length;

  return {
    files,
    totalCount,
    listToken,
    nextOffset: end < totalCount ? end : undefined,
  };
}

export function boundedPatch(
  patch: string,
  truncated: boolean,
  summaryBytes: number,
): Pick<GitDiff, "patch" | "truncated"> {
  const patchEnvelopeBytes = 256;
  const budget = agentLimits.resultBytes - summaryBytes - patchEnvelopeBytes;

  if (Buffer.byteLength(JSON.stringify(patch)) > budget) {
    let low = 0;
    let high = patch.length;

    while (low < high) {
      const mid = Math.ceil((low + high) / 2);

      if (Buffer.byteLength(JSON.stringify(patch.slice(0, mid))) <= budget) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }

    patch = patch.slice(0, low).replace(/[\uD800-\uDBFF]$/, "");
    truncated = true;
  }

  return { patch, truncated };
}

// The parser needs the context prefix even on blank lines to avoid silently losing them.
const patchConfig = ["-c", "core.quotePath=true", "-c", "diff.suppressBlankEmpty=false"];

type PatchTarget = Pick<DiffSummary, "path" | "oldPath" | "status">;

type FilePatch = Pick<GitDiff, "summary" | "patch" | "truncated">;

function unavailableChange(): AppError {
  return new AppError("conflict", "Selected change no longer applies; refresh", {
    reason: "change_unavailable",
  });
}

async function readFilePatch(
  repo: Repo,
  revisions: string[],
  target: PatchTarget,
  signal: AbortSignal,
): Promise<FilePatch> {
  const { path, oldPath, status } = target;
  const untracked: boolean = status === "?";
  const args: string[] = [...patchConfig, "diff"];

  const patchOptions: string[] = [...metadataOptions, "--full-index", "--patch"];

  if (untracked) {
    // Prefix a filename of "-" so Git never substitutes its standard input.
    args.push("--no-index", ...patchOptions, "--", "/dev/null", `./${path}`);
  } else {
    const renameOption: string = oldPath ? "--find-renames" : "--no-renames";
    const paths = oldPath ? renamePathspecs(oldPath, path) : leafPathspecs([path]);

    args.push(...patchOptions, renameOption, ...revisions, "--", ...paths);
  }

  const output = await gitRead(repo.rootPath, args, signal, {
    allowedCodes: untracked ? [0, 1] : [0],
    truncate: true,
  });

  // --raw --numstat -z -p terminates the machine-readable section with a second NUL.
  const boundary: number = output.bytes.indexOf("\0\0");

  if (boundary < 0 || output.bytes.subarray(0, 2).equals(Buffer.from("::"))) {
    throw unavailableChange();
  }

  let change: GitDiffFile | undefined;
  let statistics: Statistics | undefined;

  const reader = diffMetadataReader(
    (file: GitDiffFile): void => {
      if (change) {
        throw unavailableChange();
      }

      change = file;
    },
    (_path: GitPath, stats: Statistics): void => {
      statistics = stats;
    },
  );

  reader.data(output.bytes.subarray(0, boundary + 1));
  reader.end();
  if (!change || !statistics) {
    throw unavailableChange();
  }

  if (
    !untracked &&
    (change.path !== path || change.oldPath !== oldPath || change.status !== status)
  ) {
    throw unavailableChange();
  }

  const patch: string = new TextDecoder().decode(output.bytes.subarray(boundary + 2), {
    stream: output.truncated,
  });

  const summary: DiffSummary = {
    ...change,
    ...statistics,
    status,
    path,
    oldPath,
  };

  return { summary, patch, truncated: output.truncated };
}

export async function readDiff(
  repo: Repo,
  source: GitDiffSource,
  target: PatchTarget,
  signal: AbortSignal,
): Promise<GitDiff> {
  const path: string = relativePath(target.path);

  const oldPath: string | undefined =
    target.oldPath === undefined ? undefined : relativePath(target.oldPath);

  if (path === "." || oldPath === "." || path === oldPath) {
    throw new AppError("invalid_argument", "Select a file change within the repository");
  }

  const { status } = target;

  if ((status === "R") !== (oldPath !== undefined)) {
    if (source.side === "commit") {
      throw new AppError("not_found", "Select both paths of the renamed file");
    }

    throw unavailableChange();
  }

  const revisions: string[] = await readDiffRevisions(repo, source, signal);

  if (status === "?") {
    const includesUntracked =
      source.side === "worktree" || (source.side === "compare" && !source.tipOid);

    if (!includesUntracked) {
      throw new AppError("invalid_argument", "Untracked files require a working tree comparison");
    }

    // A nested repository has a status entry, but a file-only pathspec excludes it.
    if (!(await checkUntrackedDiffFile(repo, path, signal))) {
      throw unavailableChange();
    }

    const untracked = await gitRead(
      repo.rootPath,
      ["ls-files", "--others", "--exclude-standard", "-z", "--", ...leafPathspecs([path])],
      signal,
    );

    if (!untracked.bytes.equals(Buffer.from(path + "\0"))) {
      throw unavailableChange();
    }
  }

  const result: FilePatch = await readFilePatch(repo, revisions, { path, oldPath, status }, signal);

  const { summary, patch, truncated } = result;

  const version: string = hash("sha256", JSON.stringify([repo.id, source, summary, patch]));
  const fields = { summary, version };

  return {
    ...fields,
    ...boundedPatch(patch, truncated, Buffer.byteLength(JSON.stringify(fields))),
  };
}
