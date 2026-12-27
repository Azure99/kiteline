import { agentLimits } from "../limits.js";
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { open, opendir, readlink, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  AppError,
  indexRenameSource,
  isGitChangeOnSide,
  isUntracked,
  record,
  string,
  type DiscardScope,
  type GitEntry,
  type GitPath,
  type GitReview,
  type Repo,
  type RpcResult,
} from "@kiteline/shared/protocol";
import { entryInfo, gitMetadataPath, relativePath, sameObject } from "../files/paths.js";
import { reservePublicationTargets, withPublicationLock } from "../files/publish.js";
import { rejectOpenWrite } from "../files/temporary.js";
import { gitRead, gitProgressError, gitWrite } from "./process.js";
import { gitPath, leafPathspecs, literalPathspec, NulRecords } from "./format.js";
import { headIdentity } from "./observe.js";
import {
  modeType,
  observeIndex,
  readStatus,
  type StatusChange,
  withChangeTokens,
} from "./status.js";

interface Leaf {
  mode: string;
  oid: string;
  stage: number;
}

const leaf = (item?: Leaf) => item && ["file", "symlink", "gitlink"].includes(modeType(item.mode));
const nul = (paths: string[]) => Buffer.from(paths.join("\0") + "\0");

function checkGitPathCount(value: unknown): asserts value is unknown[] {
  if (!Array.isArray(value) || !value.length || value.length > agentLimits.listPageEntries * 2) {
    throw new AppError("invalid_argument", "Select files from the current page");
  }
}

function validateGitPaths(paths: string[]): void {
  if (Buffer.byteLength(JSON.stringify({ changedPaths: paths })) > agentLimits.resultBytes) {
    throw new AppError(
      "limit_exceeded",
      "Selected paths exceed the size limit; select fewer items",
    );
  }

  if (
    paths.some(
      (path) =>
        path === "." ||
        path
          .split("/")
          .some((part) => (process.platform === "win32" ? part.toLowerCase() : part) === ".git"),
    )
  ) {
    throw new AppError("invalid_argument", "Cannot operate on the repository root or Git metadata");
  }
}

export function gitPaths(value: unknown): string[] {
  checkGitPathCount(value);
  const paths = [...new Set(value.map(relativePath))];

  validateGitPaths(paths);

  return paths;
}

export function expectedChanges(value: unknown): Map<string, string> {
  const entries = Object.entries(record(value));

  checkGitPathCount(entries);
  const changes = new Map<string, string>();

  for (const [input, token] of entries) {
    const path = relativePath(input);

    if (changes.has(path)) {
      throw new AppError("invalid_argument", "Select each Git path only once");
    }

    changes.set(path, string(token, "Git change token"));
  }

  validateGitPaths([...changes.keys()]);

  return changes;
}

export async function checkedGitPaths(
  repo: Repo,
  paths: string[],
  signal: AbortSignal,
): Promise<string[]> {
  const ordered = paths.toSorted();

  for (const path of ordered) {
    signal.throwIfAborted();
    if (await gitMetadataPath(repo.rootPath, path)) {
      throw new AppError("invalid_argument", "Cannot operate on Git metadata");
    }
  }

  return ordered;
}

export function discardScope(value: unknown): DiscardScope {
  if (value !== "worktree" && value !== "all") {
    throw new AppError("invalid_argument", "Invalid discard scope");
  }

  return value;
}

class Blockers {
  paths = new Set<string>();
  invalid = new Set<string>();
  truncated = false;
  private bytes = 0;
  add(value: string | Buffer) {
    this.addPath(typeof value === "string" ? { path: value } : gitPath(value));
  }

  addPath(item: GitPath): void {
    const path = item.path ?? item.pathError!;
    const target = item.path === undefined ? this.invalid : this.paths;

    if (target.has(path)) {
      return;
    }

    const size = Buffer.byteLength(JSON.stringify(path)) + 1;

    if (
      this.paths.size + this.invalid.size >= agentLimits.listPageEntries ||
      this.bytes + size > agentLimits.resultBytes - 4096
    ) {
      this.truncated = true;

      return;
    }

    target.add(path);
    this.bytes += size;
  }

  check(message: string) {
    if (this.paths.size || this.invalid.size || this.truncated) {
      throw new AppError("conflict", message, {
        blockedPaths: [...this.paths],
        ...(this.invalid.size ? { invalidPaths: [...this.invalid] } : {}),
        truncated: this.truncated,
      });
    }
  }
}

export async function readRebaseAbortBlockers(repo: Repo, signal: AbortSignal): Promise<Blockers> {
  const blocked = new Blockers();

  // A rebase abort can discard tracked edits even outside the conflicting files.
  await readStatus(repo, signal, (entry) => {
    if (isUntracked(entry) || !isGitChangeOnSide(entry, "worktree")) {
      return;
    }

    blocked.addPath(entry);
  });

  return blocked;
}

async function indexRecords(
  repo: Repo,
  signal: AbortSignal,
  each: (path: Buffer, entry: Leaf) => void,
) {
  const reader = new NulRecords((record) => {
    const tab = record.indexOf(9);
    const [mode, oid, stage] = record.subarray(0, tab).toString("ascii").split(" ");

    each(record.subarray(tab + 1), { mode: mode!, oid: oid!, stage: Number(stage) });
  });

  await gitRead(repo.rootPath, ["ls-files", "--stage", "-z"], signal, { onData: reader.data });
  reader.end();
}

async function leaves(
  repo: Repo,
  paths: string[],
  source: "HEAD" | "index",
  signal: AbortSignal,
): Promise<Map<string, Leaf>> {
  const wanted = new Map(paths.map((path) => [Buffer.from(path).toString("hex"), path]));
  const found = new Map<string, Leaf>();

  if (source === "index") {
    await indexRecords(repo, signal, (path, entry) => {
      const selected = wanted.get(path.toString("hex"));

      if (selected !== undefined && entry.stage === 0) {
        found.set(selected, entry);
      }
    });
  } else if ((await headIdentity(repo.rootPath, signal)).oid) {
    const reader = new NulRecords((record) => {
      const tab = record.indexOf(9);
      const path = wanted.get(record.subarray(tab + 1).toString("hex"));
      const [mode, , oid] = record.subarray(0, tab).toString("ascii").split(" ");

      if (path !== undefined) {
        found.set(path, { mode: mode!, oid: oid!, stage: 0 });
      }
    });

    await gitRead(repo.rootPath, ["ls-tree", "-r", "-z", "--full-tree", "HEAD"], signal, {
      onData: reader.data,
    });

    reader.end();
  }

  return found;
}

type ChangeScope = "staged" | DiscardScope;

function changedSelection(path: string): AppError {
  return new AppError("conflict", `${path} has changed state; refresh`);
}

function hasGitlink(entry: GitEntry | undefined): boolean {
  return entry !== undefined && Object.values(entry.types).includes("gitlink");
}

function renameSource(entry: GitEntry, scope: ChangeScope): string | undefined {
  if (scope === "worktree") {
    return;
  }

  if (scope === "all" && entry.worktreeStatus === "R") {
    return entry.oldPath;
  }

  return indexRenameSource(entry);
}

async function readSelectedChanges(
  repo: Repo,
  paths: string[],
  scope: ChangeScope,
  signal: AbortSignal,
): Promise<Map<string, StatusChange>> {
  const wanted = new Set(paths);
  const found = new Map<string, StatusChange>();
  const renamed = new Map<string, StatusChange>();

  await readStatus(repo, signal, (entry, version) => {
    if (entry.path === undefined) {
      return;
    }

    // Unmerged entries can be staged or unstaged. Discard checks their scope separately.
    if (scope !== "all" && !entry.conflict && !isGitChangeOnSide(entry, scope)) {
      return;
    }

    if (wanted.has(entry.path)) {
      // For discard-all a staged deletion takes precedence over its untracked replacement.
      if (!isUntracked(entry) || !found.has(entry.path)) {
        found.set(entry.path, { entry, version });
      }
    }

    const source = renameSource(entry, scope);

    if (source && wanted.has(source)) {
      renamed.set(source, { entry, version });
    }
  });

  for (const path of paths) {
    if (found.has(path)) {
      continue;
    }

    const origin = renamed.get(path);

    if (!origin) {
      throw changedSelection(path);
    }

    found.set(path, origin);
  }

  return found;
}

async function checkIndex(repo: Repo, add: string[], remove: string[], signal: AbortSignal) {
  const key = (path: string) => Buffer.from(path).toString("hex");
  const removed = new Set(remove.map(key));
  const targets = new Set(add.map(key));
  const ancestors = new Set<string>();

  for (const path of add) {
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
      ancestors.add(key(path.slice(0, slash)));
    }
  }

  const blocked = new Blockers();

  await indexRecords(repo, signal, (path) => {
    const identity = path.toString("hex");

    if (removed.has(identity)) {
      return;
    }

    if (ancestors.has(identity)) {
      blocked.add(path);

      return;
    }

    for (let slash = path.indexOf(47); slash !== -1; slash = path.indexOf(47, slash + 1)) {
      if (targets.has(path.subarray(0, slash).toString("hex"))) {
        blocked.add(path);

        return;
      }
    }
  });

  blocked.check(
    "Stage the deletion of the related old item or unstage the related new item before operating on this file",
  );
}

// Hold the publication lock so a temporary file cannot be observed between close and rename.
async function diskTarget(repo: Repo, path: string) {
  const parts = path.split("/");

  for (let i = 0; i < parts.length; i++) {
    const current = parts.slice(0, i + 1).join("/");
    let info;

    try {
      info = await entryInfo(join(repo.rootPath, current));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }

      throw error;
    }

    if (i < parts.length - 1 && info.isDirectory()) {
      continue;
    }

    if (current === path) {
      rejectOpenWrite(info);
    }

    return { path: current, info };
  }
}

async function forceRemove(repo: Repo, paths: string[], signal: AbortSignal) {
  if (paths.length) {
    await gitWrite(repo.rootPath, ["update-index", "--force-remove", "-z", "--stdin"], signal, {
      input: nul(paths),
    });
  }
}

async function steps(run: (done: (paths: string[]) => void) => Promise<void>) {
  const changed = new Set<string>();

  try {
    await run((paths) => paths.forEach((path) => changed.add(path)));
  } catch (error) {
    throw gitProgressError(error, changed.size > 0, { changedPaths: [...changed] });
  }

  return { changedPaths: [...changed] };
}

export async function stagePaths(
  repo: Repo,
  expected: Map<string, string>,
  signal: AbortSignal,
): Promise<RpcResult<"git.stage">> {
  const paths = await checkedGitPaths(repo, [...expected.keys()], signal);
  const disk = new Map<string, BigIntStats | undefined>();

  const releaseTargets = await withPublicationLock(async () => {
    for (const path of paths) {
      signal.throwIfAborted();
      const target = await diskTarget(repo, path);

      disk.set(path, target?.path === path ? target.info : undefined);
    }

    return reservePublicationTargets(repo.rootPath, paths);
  }, signal);

  return stageReservedPaths(repo, expected, disk, signal).finally(releaseTargets);
}

async function stageReservedPaths(
  repo: Repo,
  expected: Map<string, string>,
  disk: Map<string, BigIntStats | undefined>,
  signal: AbortSignal,
): Promise<RpcResult<"git.stage">> {
  const entries = await readSelectedChanges(repo, [...disk.keys()], "worktree", signal);
  const remove: string[] = [];
  const add: string[] = [];

  for (const [path, info] of disk) {
    const entry = withChangeTokens(entries.get(path)!, info);

    if (entry.stageToken !== expected.get(path)) {
      throw changedSelection(path);
    }

    if (entry.conflict && hasGitlink(entry)) {
      throw new AppError(
        "unsupported",
        "Resolve submodule conflicts in the submodule repository or terminal",
      );
    }

    const stageDeletion = !info || (info.isDirectory() && entry.worktreeStatus === "D");
    const reportedDeletion = entry.types.worktree === "absent";

    if (stageDeletion !== reportedDeletion) {
      throw changedSelection(path);
    }

    if (stageDeletion) {
      remove.push(path);
    } else if (entry.submodule) {
      if (!entry.submodule.commitChanged || !info.isDirectory()) {
        throw new AppError(
          "unsupported",
          "Only submodule contents have changed; handle them in the submodule repository",
        );
      }

      add.push(path);
    } else if (info.isFile() || info.isSymbolicLink()) {
      add.push(path);
    } else {
      throw new AppError(
        "conflict",
        `${path} is a directory or special item and cannot be staged recursively`,
      );
    }
  }

  await checkIndex(repo, add, remove, signal);

  return steps(async (done) => {
    await forceRemove(repo, remove, signal);
    done(remove);
    if (add.length) {
      await gitWrite(
        repo.rootPath,
        ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
        signal,
        { input: nul(leafPathspecs(add)) },
      );

      done(add);
    }
  });
}

export async function unstagePaths(
  repo: Repo,
  expected: Map<string, string>,
  signal: AbortSignal,
): Promise<RpcResult<"git.unstage">> {
  const paths = await checkedGitPaths(repo, [...expected.keys()], signal);
  const entries = await readSelectedChanges(repo, paths, "staged", signal);

  for (const path of paths) {
    if (withChangeTokens(entries.get(path)!).unstageToken !== expected.get(path)) {
      throw changedSelection(path);
    }
  }

  const head = await leaves(repo, paths, "HEAD", signal);
  const remove: string[] = [];
  const add: string[] = [];

  for (const path of paths) {
    if (leaf(head.get(path))) {
      add.push(path);
    } else {
      remove.push(path);
    }
  }

  await checkIndex(repo, add, remove, signal);

  return steps(async (done) => {
    await forceRemove(repo, remove, signal);
    done(remove);
    if (add.length) {
      await gitWrite(
        repo.rootPath,
        [
          "restore",
          "--no-recurse-submodules",
          "--source=HEAD",
          "--staged",
          "--pathspec-from-file=-",
          "--pathspec-file-nul",
        ],
        signal,
        { input: nul(add.map(literalPathspec)) },
      );

      done(add);
    }
  });
}

interface DiscardPlan {
  review: GitReview;
  items: Map<string, DiscardItem>;
  restore: string[];
  remove: string[];
  unlink: string[];
}

interface DiscardItem {
  source: Leaf | undefined;
  untracked: boolean;
  missingIndexVersion: boolean;
  disk:
    | {
        info: BigIntStats;
        contentDigest: Buffer;
      }
    | undefined;
}

async function readDiscardDisk(
  repo: Repo,
  path: string,
  blocked: Blockers,
  signal: AbortSignal,
): Promise<DiscardItem["disk"]> {
  const target = await withPublicationLock(() => diskTarget(repo, path), signal);

  if (!target) {
    return;
  }

  if (target.path !== path) {
    blocked.add(target.path);

    return;
  }

  const { info } = target;

  if (info.isDirectory()) {
    blocked.add(path);

    const directory = await opendir(join(repo.rootPath, path), {
      encoding: "buffer" as BufferEncoding,
    });

    try {
      for await (const entry of directory) {
        blocked.add(
          Buffer.concat([
            Buffer.from(path + "/"),
            Buffer.isBuffer(entry.name) ? entry.name : Buffer.from(entry.name),
          ]),
        );

        if (blocked.truncated) {
          break;
        }
      }
    } finally {
      await directory.close().catch(() => {});
    }

    return;
  }

  if (!info.isFile() && !info.isSymbolicLink()) {
    blocked.add(path);

    return;
  }

  return readFileDigest(repo, path, info, signal);
}

async function readFileDigest(
  repo: Repo,
  path: string,
  info: BigIntStats,
  signal: AbortSignal,
): Promise<NonNullable<DiscardItem["disk"]>> {
  if (info.isFile()) {
    const handle = await open(
      join(repo.rootPath, path),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );

    const content = createHash("sha256");

    try {
      if (!(await handle.stat()).isFile()) {
        throw changedSelection(path);
      }

      for await (const data of handle.createReadStream()) {
        signal.throwIfAborted();
        content.update(data);
      }
    } finally {
      await handle.close();
    }

    return { info, contentDigest: content.digest() };
  }

  return {
    info,
    contentDigest: createHash("sha256")
      .update(await readlink(join(repo.rootPath, path), { encoding: "buffer" }))
      .digest(),
  };
}

export async function checkUntrackedDiffFile(
  repo: Repo,
  path: string,
  signal: AbortSignal,
): Promise<boolean> {
  const target = await withPublicationLock(() => diskTarget(repo, path), signal);

  if (target?.path !== path) {
    return false;
  }

  if (target.info.isFile()) {
    return true;
  }

  if (target.info.isSymbolicLink()) {
    // Git --no-index treats a directory link as a directory and looks for "null" inside.
    try {
      if (!(await stat(join(repo.rootPath, path))).isDirectory()) {
        return true;
      }
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error)) {
        throw error;
      }

      if (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP") {
        return true;
      }

      throw error;
    }
  }

  throw new AppError("unsupported", "This item cannot be compared as a file");
}

async function readDiscardItems(
  repo: Repo,
  requested: string[],
  scope: DiscardScope,
  signal: AbortSignal,
) {
  const selected = await readSelectedChanges(repo, requested, scope, signal);

  const paths = new Set(requested);
  const renamedOrigins = new Set<string>();

  for (const { entry } of selected.values()) {
    const source = renameSource(entry, scope);

    if (source) {
      paths.add(source);
      renamedOrigins.add(source);
    }
  }

  if (paths.size > agentLimits.listPageEntries * 2) {
    throw new AppError("limit_exceeded", "Too many related paths; select fewer items");
  }

  const ordered = [...paths].sort();
  const index = await leaves(repo, ordered, "index", signal);
  const source = scope === "all" ? await leaves(repo, ordered, "HEAD", signal) : index;
  const blocked = new Blockers();
  const items = new Map<string, DiscardItem>();

  for (const path of ordered) {
    signal.throwIfAborted();
    const entry = selected.get(path)?.entry;
    const renameOrigin = renamedOrigins.has(path);
    const untracked = !!entry && isUntracked(entry) && !renameOrigin;
    const from = untracked ? undefined : source.get(path);

    if (from?.mode === "160000" || index.get(path)?.mode === "160000" || hasGitlink(entry)) {
      throw new AppError(
        "unsupported",
        "The parent repository cannot discard submodule contents; handle them in the submodule repository",
      );
    }

    if (scope === "worktree" && entry?.conflict) {
      throw new AppError(
        "unsupported",
        "Conflicting item has no single index content; edit the file or explicitly discard all changes",
      );
    }

    // Porcelain reports the missing version even if git add -N left an index placeholder.
    items.set(path, {
      source: from,
      untracked,
      missingIndexVersion: renameOrigin || entry?.types.index === "absent",
      disk: await readDiscardDisk(repo, path, blocked, signal),
    });
  }

  blocked.check("Move or delete blocking items in Files first, then review the discard again");

  return items;
}

function removesSameEntry(
  items: Map<string, DiscardItem>,
  removed: string[],
  info: BigIntStats,
): boolean {
  // On case-insensitive volumes a rename can appear as a deletion and an addition.
  // With more than one link, identity alone cannot prove the names alias the same entry.
  if (info.nlink !== 1n) {
    return false;
  }

  return removed.some((path) => {
    const other = items.get(path)?.disk;

    return other?.info.nlink === 1n && sameObject(info, other.info);
  });
}

function checkRestoreDestinations(
  items: Map<string, DiscardItem>,
  restore: string[],
  remove: string[],
): void {
  const blocked = new Blockers();

  for (const path of restore) {
    const { missingIndexVersion, disk } = items.get(path)!;

    if (!missingIndexVersion || !disk) {
      continue;
    }

    if (!removesSameEntry(items, remove, disk.info)) {
      blocked.add(path);
    }
  }

  blocked.check(
    "Restoring from HEAD would overwrite local files. If a case-only rename has two rows, select both together. If split across pages, back up both versions before discarding the addition (this deletes the file), then refresh and restore the old name. If a separate file occupies the old path, move it aside or unstage the change to keep it.",
  );
}

async function discardPlan(
  repo: Repo,
  requested: string[],
  scope: DiscardScope,
  signal: AbortSignal,
): Promise<DiscardPlan> {
  const observation = await observeIndex(repo, signal);
  const items = await readDiscardItems(repo, requested, scope, signal);
  const paths = [...items.keys()];

  const hash = createHash("sha256").update(
    JSON.stringify([repo.id, scope, paths, observation.token]),
  );

  const summary: GitReview["summary"] = [];

  const restore: string[] = [];
  const remove: string[] = [];
  const deleted: string[] = [];

  for (const [path, item] of items) {
    const { source, untracked, disk } = item;

    if (untracked && !disk) {
      throw changedSelection(path);
    }

    hash.update(
      JSON.stringify([path, untracked, source?.mode, source?.oid, disk?.info.mode.toString()]),
    );

    if (disk) {
      hash.update(disk.contentDigest);
    }

    if (leaf(source)) {
      restore.push(path);
      summary.push({ path, action: "restore" });
    } else {
      if (scope === "all" && !untracked) {
        remove.push(path);
      }

      if (disk) {
        deleted.push(path);
      }

      summary.push({ path, action: "delete" });
    }
  }

  if (scope === "all") {
    checkRestoreDestinations(items, restore, remove);
    await checkIndex(repo, restore, remove, signal);
  }

  if ((await observeIndex(repo, signal)).token !== observation.token) {
    throw new AppError("conflict", "HEAD/index changed during review; try again");
  }

  const review = { paths, summary, reviewToken: hash.digest("hex") };

  if (Buffer.byteLength(JSON.stringify(review)) > agentLimits.resultBytes) {
    throw new AppError("limit_exceeded", "Too many paths to confirm; select fewer items");
  }

  return { review, items, restore, remove, unlink: deleted };
}

export async function reviewDiscard(
  repo: Repo,
  paths: string[],
  scope: DiscardScope,
  signal: AbortSignal,
): Promise<GitReview> {
  return (await discardPlan(repo, paths, scope, signal)).review;
}

async function checkDiscardTarget(
  repo: Repo,
  path: string,
  expected: BigIntStats | undefined,
): Promise<void> {
  const target = await diskTarget(repo, path);

  if (!target && !expected) {
    return;
  }

  if (!expected || target?.path !== path) {
    throw changedSelection(path);
  }

  const { info } = target;

  if (!sameObject(info, expected) || info.mode !== expected.mode) {
    throw changedSelection(path);
  }

  // Unlinking another selected hard link changes ctime and link count, but not mtime.
  if (info.size !== expected.size || info.mtimeNs !== expected.mtimeNs) {
    throw changedSelection(path);
  }
}

async function checkDiscardTargets(
  repo: Repo,
  items: Map<string, DiscardItem>,
  { paths, unlinked }: { paths: string[]; unlinked: string[] },
  signal: AbortSignal,
): Promise<void> {
  for (const path of paths) {
    signal.throwIfAborted();
    let expected = items.get(path)!.disk?.info;

    if (expected && removesSameEntry(items, unlinked, expected)) {
      expected = undefined;
    }

    await checkDiscardTarget(repo, path, expected);
  }
}

export async function discard(
  repo: Repo,
  paths: string[],
  scope: DiscardScope,
  reviewToken: string,
  signal: AbortSignal,
): Promise<RpcResult<"git.discard">> {
  const plan = await discardPlan(repo, paths, scope, signal);

  if (
    plan.review.reviewToken !== reviewToken ||
    JSON.stringify(plan.review.paths) !== JSON.stringify(paths)
  ) {
    throw new AppError("conflict", "Discard scope or content has changed; review again");
  }

  const releaseTargets = await withPublicationLock(async () => {
    await checkDiscardTargets(repo, plan.items, { paths: plan.review.paths, unlinked: [] }, signal);

    return reservePublicationTargets(repo.rootPath, plan.restore);
  }, signal);

  return steps(async (done) => {
    await forceRemove(repo, plan.remove, signal);
    done(plan.remove);
    for (const path of plan.unlink) {
      await withPublicationLock(async () => {
        await checkDiscardTarget(repo, path, plan.items.get(path)!.disk!.info);
        signal.throwIfAborted();
        await unlink(join(repo.rootPath, path));
      }, signal);

      done([path]);
    }

    if (plan.restore.length) {
      if (plan.remove.length || plan.unlink.length) {
        await withPublicationLock(
          () =>
            checkDiscardTargets(
              repo,
              plan.items,
              { paths: plan.restore, unlinked: plan.unlink },
              signal,
            ),
          signal,
        );
      }

      await gitWrite(
        repo.rootPath,
        [
          "restore",
          "--no-recurse-submodules",
          ...(scope === "all" ? ["--source=HEAD", "--staged"] : []),
          "--worktree",
          "--pathspec-from-file=-",
          "--pathspec-file-nul",
        ],
        signal,
        { input: nul(plan.restore.map(literalPathspec)) },
      );

      done(plan.restore);
    }
  }).finally(releaseTargets);
}
