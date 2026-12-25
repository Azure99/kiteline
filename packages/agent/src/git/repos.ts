import { agentLimits } from "../limits.js";
import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import type { BigIntStats, Dir, Dirent } from "node:fs";
import { opendir, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  AppError,
  asError,
  type PathError,
  type Repo,
  type RepoDiscovery,
} from "@kiteline/shared/protocol";
import { CursorBudget, CursorTable } from "../cursor-budget.js";
import type { MetadataStore } from "../metadata.js";
import { gitRead } from "./process.js";
import { commandLine } from "./format.js";
import { entryInfo, realPath, sameObject } from "../files/paths.js";

interface ScanDirectory {
  path: string;
  checked: boolean;
  directory?: Dir;
}

interface Scan {
  workspaceId: string;
  root: string;
  stack: ScanDirectory[];
  pending?: Repo | PathError;
  found: Map<string, Repo>;
}

const discoveryPageOverhead = 256;

async function readEntryIfPresent(path: string): Promise<BigIntStats | undefined> {
  try {
    return await entryInfo(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return;
    }

    throw error;
  }
}

function scanIssue(root: string, path: string, error: unknown): PathError {
  return { path: relative(root, path).split(sep).join("/") || ".", error: asError(error) };
}

async function queueChildDirectory(
  scan: Scan,
  parent: string,
  rawName: Buffer,
): Promise<PathError | undefined> {
  if (!isUtf8(rawName)) {
    return scanIssue(
      scan.root,
      parent,
      new AppError(
        "unsupported",
        "Directory contains a non-UTF-8 name; this item cannot be scanned",
      ),
    );
  }

  const name: string = rawName.toString();

  if (name === ".git" || name === "node_modules") {
    return;
  }

  const path: string = join(parent, name);

  try {
    const info: BigIntStats = await entryInfo(path);

    if (!info.isDirectory()) {
      return;
    }

    if (name.toLowerCase() === ".git") {
      const metadata: BigIntStats | undefined = await readEntryIfPresent(join(parent, ".git"));

      if (metadata && sameObject(info, metadata)) {
        return;
      }
    }

    scan.stack.push({ path, checked: false });
  } catch (error) {
    return scanIssue(scan.root, path, error);
  }
}

async function identity(repo: Omit<Repo, "id" | "path" | "linked">) {
  const stats = await Promise.all(
    [repo.rootPath, repo.gitDir, repo.commonDir].map((path) => stat(path, { bigint: true })),
  );

  return createHash("sha256")
    .update(
      JSON.stringify([
        repo.rootPath,
        repo.gitDir,
        repo.commonDir,
        ...stats.map((info) => [String(info.dev), String(info.ino)]),
      ]),
    )
    .digest("hex");
}

export class Repositories {
  private byWorkspace = new Map<string, Map<string, Repo>>();
  private scans: CursorTable<Scan>;
  constructor(
    private metadata: MetadataStore,
    budget: CursorBudget,
    private registrationsChanged?: () => void,
  ) {
    this.scans = new CursorTable(
      budget,
      async (scan) => {
        await Promise.all(scan.stack.map((frame) => frame.directory?.close().catch(() => {})));
      },
      {
        expired: "Repository scan has expired; scan again",
        busy: "Repository scan is running",
        ended: "Repository scan has ended",
      },
    );
  }

  async inspect(path: string, workspaceRoot: string, signal: AbortSignal): Promise<Repo> {
    const root = await realPath(path);

    const readPath = async (option: string) =>
      realPath(
        resolve(root, commandLine((await gitRead(root, ["rev-parse", option], signal)).bytes)),
      );

    const bare =
      commandLine((await gitRead(root, ["rev-parse", "--is-bare-repository"], signal)).bytes) ===
      "true";

    const rootPath = bare ? root : await readPath("--show-toplevel");
    const within = relative(workspaceRoot, rootPath);

    if (within === ".." || within.startsWith(".." + sep) || isAbsolute(within)) {
      throw new AppError("unsupported", "Repository root is outside the workspace");
    }

    const gitDir = await readPath("--git-dir");
    const commonDir = await readPath("--git-common-dir");
    const entry = { rootPath, gitDir, commonDir, available: !bare };

    const repo: Repo = {
      ...entry,
      id: await identity(entry),
      path: within.split(sep).join("/") || ".",
      linked: gitDir !== commonDir,
    };

    signal.throwIfAborted();

    return repo;
  }

  findDiscovered(repoId: string): Repo | undefined {
    for (const repos of this.byWorkspace.values()) {
      const repo: Repo | undefined = repos.get(repoId);

      if (repo) {
        return repo;
      }
    }
  }

  async resolve(workspaceId: string, id: string, signal: AbortSignal): Promise<Repo> {
    const old: Repo | undefined = this.findDiscovered(id);

    if (!old) {
      throw new AppError(
        "not_found",
        "Repository was not found or has expired; refresh repositories",
      );
    }

    return this.verifyAndRemember(workspaceId, old, signal);
  }

  async verifyAndRemember(workspaceId: string, old: Repo, signal: AbortSignal): Promise<Repo> {
    const root = this.metadata.workspace(workspaceId).path;
    let current: Repo;

    try {
      current = await this.inspect(old.rootPath, root, signal);
    } catch (error) {
      signal.throwIfAborted();
      throw new AppError("not_found", `Repository is unavailable: ${asError(error).message}`);
    }

    if (current.id !== old.id) {
      throw new AppError("conflict", "Repository identity has changed; select it again");
    }

    if (!current.available) {
      throw new AppError("unsupported", "Bare repositories do not support worktree operations");
    }

    // A workspace can be removed while Git is resolving its paths.
    this.metadata.workspace(workspaceId);
    this.rememberObserved(workspaceId, current);

    return current;
  }

  private async discoverAndRegister(
    scan: Scan,
    path: string,
    signal: AbortSignal,
  ): Promise<Repo | PathError | undefined> {
    let repo: Repo;

    try {
      if (!(await readEntryIfPresent(join(path, ".git")))) {
        const head: BigIntStats | undefined = await readEntryIfPresent(join(path, "HEAD"));

        if (!head?.isFile()) {
          return;
        }

        const objects: BigIntStats | undefined = await readEntryIfPresent(join(path, "objects"));

        if (!objects?.isDirectory()) {
          return;
        }
      }

      repo = await this.inspect(path, scan.root, signal);
    } catch (error) {
      signal.throwIfAborted();

      return scanIssue(scan.root, path, error);
    }

    signal.throwIfAborted();
    scan.found.set(repo.id, repo);
    this.rememberObserved(scan.workspaceId, repo);

    return repo;
  }

  async discover(
    workspaceId: string,
    token: string | undefined,
    signal: AbortSignal,
  ): Promise<RepoDiscovery> {
    const root = this.metadata.workspace(workspaceId).path;

    const page = this.scans.acquire(
      token,
      () => ({
        workspaceId,
        root,
        stack: [{ path: root, checked: false }],
        found: new Map<string, Repo>(),
      }),
      signal,
      (scan) => scan.workspaceId === workspaceId && scan.root === root,
    );

    const { id, value: scan } = page;

    const scanSignal: AbortSignal = page.signal;
    const result: RepoDiscovery = { repos: [], issues: [], complete: false };

    let bytes: number = discoveryPageOverhead;
    let visited = 0;

    const started = Date.now();

    const appendToPage = (item: Repo | PathError): void => {
      const size = Buffer.byteLength(JSON.stringify(item)) + 1;

      if (size + discoveryPageOverhead > agentLimits.resultBytes) {
        throw new AppError("limit_exceeded", "Repository entry exceeds the size limit");
      }

      if (bytes + size > agentLimits.resultBytes) {
        scan.pending = item;

        return;
      }

      bytes += size;
      if ("id" in item) {
        result.repos.push(item);
      } else {
        result.issues.push(item);
      }

      scan.pending = undefined;
    };

    try {
      if (scan.pending) {
        appendToPage(scan.pending);
      }

      while (
        !scan.pending &&
        visited < agentLimits.discoveryDirectories &&
        Date.now() - started < agentLimits.discoverySlice
      ) {
        scanSignal.throwIfAborted();
        const frame: ScanDirectory | undefined = scan.stack.at(-1);

        if (!frame) {
          break;
        }

        if (!frame.checked) {
          frame.checked = true;
          visited++;

          const item: Repo | PathError | undefined = await this.discoverAndRegister(
            scan,
            frame.path,
            scanSignal,
          );

          if (!item) {
            continue;
          }

          appendToPage(item);
          if ("id" in item && !item.available) {
            scan.stack.pop();
          }

          continue;
        }

        let entry: Dirent | null;

        try {
          if (!frame.directory) {
            // Node supports raw names here, but its typings omit this encoding.
            const directory = await opendir(frame.path, { encoding: "buffer" as BufferEncoding });

            frame.directory = directory;
            scanSignal.throwIfAborted();
          }

          entry = await frame.directory.read();
          if (!entry) {
            await frame.directory.close();
            scan.stack.pop();
            continue;
          }
        } catch (error) {
          scanSignal.throwIfAborted();
          await frame.directory?.close().catch(() => {});
          scan.stack.pop();
          appendToPage(scanIssue(root, frame.path, error));
          continue;
        }

        const possibleWindowsDirectory: boolean =
          process.platform === "win32" && entry.isSymbolicLink();

        if (!entry.isDirectory() && !possibleWindowsDirectory) {
          continue;
        }

        const rawName: Buffer = Buffer.isBuffer(entry.name) ? entry.name : Buffer.from(entry.name);
        const issue: PathError | undefined = await queueChildDirectory(scan, frame.path, rawName);

        if (issue) {
          appendToPage(issue);
        }
      }

      scanSignal.throwIfAborted();
      result.complete = scan.stack.length === 0 && !scan.pending;
      if (result.complete) {
        this.byWorkspace.set(workspaceId, scan.found);
        this.registrationsChanged?.();
      } else {
        result.scanCursor = id;
      }

      return result;
    } finally {
      await page.finish(result.scanCursor !== undefined);
    }
  }

  release(id: string): Promise<void> {
    return this.scans.release(id);
  }

  knownForWorkspace(workspaceId: string, repoId: string): Repo | undefined {
    return this.byWorkspace.get(workspaceId)?.get(repoId);
  }

  knownAtRoot(workspaceId: string, rootPath: string): Repo | undefined {
    for (const repo of this.byWorkspace.get(workspaceId)?.values() ?? []) {
      if (repo.rootPath === rootPath) {
        return repo;
      }
    }
  }

  async forgetWorkspace(workspaceId: string): Promise<void> {
    this.byWorkspace.delete(workspaceId);
    this.registrationsChanged?.();
    await this.scans.close((scan) => scan.workspaceId === workspaceId);
  }

  close(): Promise<void> {
    this.byWorkspace.clear();

    return this.scans.close();
  }

  private rememberObserved(workspaceId: string, repo: Repo): void {
    let repos: Map<string, Repo> | undefined = this.byWorkspace.get(workspaceId);

    if (!repos) {
      repos = new Map<string, Repo>();
      this.byWorkspace.set(workspaceId, repos);
    }

    if (!repos.has(repo.id)) {
      repos.set(repo.id, repo);
      this.registrationsChanged?.();
    }
  }
}
