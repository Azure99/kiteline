import { agentLimits } from "../limits.js";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, opendir, readlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  AppError,
  indexRenameSource,
  isUntracked,
  type DiscardScope,
  type GitEntry,
  type GitReview,
  type Repo,
  type RpcResult,
} from "@kiteline/shared/protocol";
import { entryInfo, gitMetadataPath, relativePath } from "../files/paths.js";
import { gitRead, gitProgressError, gitWrite } from "./process.js";
import { gitPath, leafPathspecs, literalPathspec, NulRecords } from "./format.js";
import { headIdentity, observeIndex } from "./observe.js";
import { modeType, readStatus } from "./status.js";

interface Leaf {
  mode: string;
  oid: string;
  stage: number;
}

const leaf = (item?: Leaf) => item && ["file", "symlink", "gitlink"].includes(modeType(item.mode));
const nul = (paths: string[]) => Buffer.from(paths.join("\0") + "\0");

export function gitPaths(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > agentLimits.listPageEntries * 2) {
    throw new AppError("invalid_argument", "Select files from the current page");
  }

  const paths = [...new Set(value.map(relativePath))];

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

  return paths.sort();
}

export async function checkedGitPaths(repo: Repo, paths: string[], signal: AbortSignal) {
  for (const path of paths) {
    signal.throwIfAborted();
    if (await gitMetadataPath(repo.rootPath, path)) {
      throw new AppError("invalid_argument", "Cannot operate on Git metadata");
    }
  }

  return paths;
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
    const item = typeof value === "string" ? { path: value } : gitPath(value);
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

async function selectedStatus(
  repo: Repo,
  paths: string[],
  signal: AbortSignal,
  { renameOrigins }: { renameOrigins: "none" | "index" | "all" },
) {
  const wanted = new Set(paths);
  const found = new Map<string, GitEntry>();
  const renamed = new Map<string, GitEntry>();

  await readStatus(repo, signal, (entry) => {
    if (entry.path === undefined) {
      return;
    }

    if (wanted.has(entry.path)) {
      found.set(entry.path, entry);
    }

    if (
      renameOrigins !== "none" &&
      entry.oldPath &&
      (indexRenameSource(entry) || (renameOrigins === "all" && entry.worktreeStatus === "R")) &&
      wanted.has(entry.oldPath)
    ) {
      renamed.set(entry.oldPath, entry);
    }
  });

  for (const [path, entry] of renamed) {
    const current = found.get(path);

    if (!current || (renameOrigins === "index" && isUntracked(current))) {
      found.set(path, entry);
    }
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
  paths: string[],
  signal: AbortSignal,
): Promise<RpcResult<"git.stage">> {
  const entries = await selectedStatus(repo, paths, signal, { renameOrigins: "none" });
  const remove: string[] = [];
  const add: string[] = [];

  for (const path of paths) {
    const entry = entries.get(path);

    if (!entry || entry.worktreeStatus === ".") {
      throw new AppError("conflict", `${path} has changed state; refresh`);
    }

    if (entry.conflict && Object.values(entry.types).includes("gitlink")) {
      throw new AppError(
        "unsupported",
        "Resolve submodule conflicts in the submodule repository or terminal",
      );
    }

    const target = await diskTarget(repo, path);
    const info = target?.path === path ? target.info : undefined;

    if (!info || (info.isDirectory() && entry.worktreeStatus === "D")) {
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
  paths: string[],
  signal: AbortSignal,
): Promise<RpcResult<"git.unstage">> {
  const entries = await selectedStatus(repo, paths, signal, { renameOrigins: "index" });
  const head = await leaves(repo, paths, "HEAD", signal);
  const remove: string[] = [];
  const add: string[] = [];

  for (const path of paths) {
    const entry = entries.get(path);

    // Keep unmerged entries eligible so HEAD can replace the index without changing the worktree.
    if (!entry || [".", "?"].includes(entry.indexStatus)) {
      throw new AppError("conflict", `${path} has changed state; refresh`);
    }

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
  restore: string[];
  remove: string[];
  unlink: string[];
}

interface DiscardItem {
  path: string;
  source: Leaf | undefined;
  untracked: boolean;
  disk:
    | {
        mode: string;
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
  const target = await diskTarget(repo, path);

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

  const mode = String(info.mode);

  if (info.isFile()) {
    const handle = await open(
      join(repo.rootPath, path),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );

    const content = createHash("sha256");

    try {
      if (!(await handle.stat()).isFile()) {
        blocked.add(path);

        return;
      }

      for await (const data of handle.createReadStream()) {
        signal.throwIfAborted();
        content.update(data);
      }
    } finally {
      await handle.close();
    }

    return { mode, contentDigest: content.digest() };
  }

  if (info.isSymbolicLink()) {
    return {
      mode,
      contentDigest: createHash("sha256")
        .update(await readlink(join(repo.rootPath, path), { encoding: "buffer" }))
        .digest(),
    };
  }

  blocked.add(path);
}

async function readDiscardItems(
  repo: Repo,
  requested: string[],
  scope: DiscardScope,
  signal: AbortSignal,
) {
  const selected = await selectedStatus(repo, requested, signal, {
    renameOrigins: scope === "all" ? "all" : "none",
  });

  const paths = new Set(requested);
  const renamedOrigins = new Set<string>();

  for (const path of requested) {
    const entry = selected.get(path);

    if (!entry || (scope === "worktree" && entry.worktreeStatus === ".")) {
      throw new AppError("conflict", `${path} has changed state; refresh`);
    }

    if (
      scope === "all" &&
      entry.oldPath &&
      (indexRenameSource(entry) || entry.worktreeStatus === "R")
    ) {
      paths.add(entry.oldPath);
      renamedOrigins.add(entry.oldPath);
    }
  }

  if (paths.size > agentLimits.listPageEntries * 2) {
    throw new AppError("limit_exceeded", "Too many related paths; select fewer items");
  }

  const ordered = [...paths].sort();
  const index = await leaves(repo, ordered, "index", signal);
  const source = scope === "all" ? await leaves(repo, ordered, "HEAD", signal) : index;
  const blocked = new Blockers();
  const items: DiscardItem[] = [];

  for (const path of ordered) {
    signal.throwIfAborted();
    const entry = selected.get(path);
    const untracked = !!entry && isUntracked(entry) && !renamedOrigins.has(path);
    const from = untracked ? undefined : source.get(path);

    if (
      from?.mode === "160000" ||
      index.get(path)?.mode === "160000" ||
      Object.values(entry?.types ?? {}).includes("gitlink")
    ) {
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

    items.push({
      path,
      source: from,
      untracked,
      disk: await readDiscardDisk(repo, path, blocked, signal),
    });
  }

  blocked.check("Move or delete blocking items in Files first, then review the discard again");

  return items;
}

async function discardPlan(
  repo: Repo,
  requested: string[],
  scope: DiscardScope,
  signal: AbortSignal,
): Promise<DiscardPlan> {
  const observation = await observeIndex(repo, signal);
  const items = await readDiscardItems(repo, requested, scope, signal);
  const paths = items.map((item) => item.path);

  const hash = createHash("sha256").update(
    JSON.stringify([repo.id, scope, paths, observation.token]),
  );

  const summary: GitReview["summary"] = [];

  const restore: string[] = [];
  const remove: string[] = [];
  const deleted: string[] = [];

  for (const { path, source, untracked, disk } of items) {
    hash.update(JSON.stringify([path, source ?? null, disk?.mode ?? null]));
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
    await checkIndex(repo, restore, remove, signal);
  }

  if ((await observeIndex(repo, signal)).token !== observation.token) {
    throw new AppError("conflict", "HEAD/index changed during review; try again");
  }

  const review = { paths, summary, reviewToken: hash.digest("hex") };

  if (Buffer.byteLength(JSON.stringify(review)) > agentLimits.resultBytes) {
    throw new AppError("limit_exceeded", "Too many paths to confirm; select fewer items");
  }

  return { review, restore, remove, unlink: deleted };
}

export async function reviewDiscard(
  repo: Repo,
  paths: string[],
  scope: DiscardScope,
  signal: AbortSignal,
) {
  return (await discardPlan(repo, paths, scope, signal)).review;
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

  return steps(async (done) => {
    await forceRemove(repo, plan.remove, signal);
    done(plan.remove);
    for (const path of plan.unlink) {
      signal.throwIfAborted();
      await unlink(join(repo.rootPath, path));
      done([path]);
    }

    if (plan.restore.length) {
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
  });
}
