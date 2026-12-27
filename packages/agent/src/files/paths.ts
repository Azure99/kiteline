import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { getSystemErrorName, promisify } from "node:util";
import type { BigIntStats } from "node:fs";
import { lstat, readlink, realpath, stat } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  posix,
  resolve,
  sep,
  toNamespacedPath,
} from "node:path";
import {
  AppError,
  absolutePath,
  checkEntryName,
  record,
  string,
  type Entry,
  type FileSource,
} from "@kiteline/shared/protocol";
import { nativeDirectory } from "@kiteline/shared/node/paths";
import { windowsNative } from "@kiteline/shared/windows/native";
import { hasGitWrites, rejectReservedTarget } from "./publish.js";

let operatingSystem: "windows" | "macos" | "linux";

if (process.platform === "win32") {
  operatingSystem = "windows";
} else if (process.platform === "darwin") {
  operatingSystem = "macos";
} else {
  operatingSystem = "linux";
}

export function relativePath(value: unknown): string {
  const path = string(value, "path");

  if (posix.isAbsolute(path) || path.split("/").includes("..")) {
    throw new AppError("invalid_argument", "A relative path within the workspace is required");
  }

  for (const part of path.split("/")) {
    if (part && part !== ".") {
      checkEntryName(part, operatingSystem);
    }
  }

  return posix.normalize(path).replace(/\/$/, "") || ".";
}

export function fileSource(input: unknown): FileSource {
  const source = record(input);

  return {
    path: relativePath(source.path),
    version: string(source.version, "source version"),
  };
}

export function entryName(value: unknown): string {
  return checkEntryName(value, operatingSystem);
}

const nameHelper = resolve(nativeDirectory, "bin/entry-name");

async function storedName(path: string, signal?: AbortSignal): Promise<string | undefined> {
  let output: Buffer;

  try {
    ({ stdout: output } = await promisify(execFile)(nameHelper, [path], {
      encoding: "buffer",
      maxBuffer: 4096,
      signal,
    }));
  } catch (error) {
    const result = error as { code?: number; stderr?: Buffer };

    if (result.code === 1 && /^\d+\n$/.test(String(result.stderr))) {
      const code = getSystemErrorName(-Number(String(result.stderr).trim()));

      const pathError = Object.assign(new Error(`${code}: ${path}`), { code });

      if (unavailablePath(pathError)) {
        return;
      }

      throw pathError;
    }

    throw error;
  }

  if (!isUtf8(output)) {
    throw new AppError("unsupported", "Name is not valid UTF-8");
  }

  return entryName(output.toString());
}

// Traversal supplies stored names. Only caller-provided names need spelling resolution.
export async function logicalPath(
  root: string,
  input: string,
  { newLeaf, signal }: { newLeaf?: boolean; signal?: AbortSignal } = {},
): Promise<string> {
  const path = relativePath(input);

  if (process.platform !== "darwin" || path === ".") {
    return path;
  }

  const parts = path.split("/");
  let current = ".";

  for (const [index, part] of parts.entries()) {
    signal?.throwIfAborted();
    let name: string | undefined = part;

    if (!newLeaf || index < parts.length - 1) {
      name = await storedName(join(root, current, part), signal);

      // Preserve the unresolved suffix for the caller's read or write lookup.
      if (name === undefined) {
        return posix.join(current, ...parts.slice(index));
      }
    }

    current = posix.join(current, name);
  }

  return current;
}

export async function gitMetadataPath(root: string, path: string) {
  if (process.platform !== "darwin") {
    return false;
  }

  const parts = path.split("/");

  for (const [index, part] of parts.entries()) {
    if (part.toLowerCase() !== ".git") {
      continue;
    }

    const parent = join(root, ...parts.slice(0, index));

    try {
      if (
        sameObject(
          await lstat(join(parent, part), { bigint: true }),
          await lstat(join(parent, ".git"), { bigint: true }),
        )
      ) {
        return true;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }

  return false;
}

export function devicePath(value: unknown) {
  return absolutePath(value, operatingSystem);
}

const windowsFileAttributeDirectory = 0x10;
const windowsFileAttributeReparsePoint = 0x400;
const windowsReparseTagMountPoint = 0xa0000003;
const windowsReparseTagSymlink = 0xa000000c;

function windowsLinkType({ attributes, tag }: { attributes: number; tag: number }) {
  if (!(attributes & windowsFileAttributeReparsePoint)) {
    return;
  }

  if (tag === windowsReparseTagMountPoint) {
    return "junction";
  }

  if (tag === windowsReparseTagSymlink) {
    return attributes & windowsFileAttributeDirectory ? "dir" : "file";
  }

  return "unsupported";
}

export async function linkType(path: string | Buffer) {
  if (process.platform !== "win32") {
    return;
  }

  const type = windowsLinkType(
    await windowsNative().fileAttributes(toNamespacedPath(String(path))),
  );

  if (type === "unsupported") {
    throw new AppError("unsupported", `Unsupported Windows reparse point: ${String(path)}`);
  }

  return type;
}

export async function entryInfo(path: string | Buffer) {
  await linkType(path);

  return lstat(path, { bigint: true });
}

function unavailablePath(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) {
    return false;
  }

  return error.code === "ENOENT" || error.code === "ENOTDIR";
}

async function resolveByEntry(path: string, intent: "read" | "write"): Promise<string> {
  path = path.replaceAll("/", sep);
  let current = parse(path).root;
  const remaining = path.slice(current.length).split(sep).filter(Boolean);
  let links = 0;

  while (remaining.length) {
    const part = remaining.shift()!;

    if (part === ".") {
      continue;
    }

    if (part === "..") {
      current = dirname(current);
      continue;
    }

    const next = join(current, part);
    let info: BigIntStats;

    try {
      info = await entryInfo(next);
    } catch (error) {
      // A missing component followed by ".." cannot safely be collapsed.
      if (intent === "write" && unavailablePath(error) && !remaining.includes("..")) {
        rejectReservedTarget(join(next, ...remaining));
      }

      throw error;
    }

    if (info.isSymbolicLink()) {
      if (++links > 40) {
        throw new AppError("conflict", "Too many symbolic links in the write path");
      }

      const destination = await readlink(next, { encoding: "buffer" });

      if (!isUtf8(destination)) {
        throw new AppError("unsupported", "Resolved path is not valid UTF-8");
      }

      let target = destination.toString().replaceAll("/", sep);

      if (isAbsolute(target)) {
        current = parse(target).root;
        target = target.slice(current.length);
      }

      remaining.unshift(...target.split(sep).filter(Boolean));
    } else {
      current = next;
    }
  }

  return realpath(current);
}

export async function realPath(path: string, intent: "read" | "write" = "read"): Promise<string> {
  if (process.platform === "win32") {
    return resolveByEntry(path, intent);
  }

  let resolved: Buffer;

  try {
    resolved = await realpath(path, { encoding: "buffer" });
  } catch (error) {
    // A checkout can remove the target while holding the worktree. Follow even dangling
    // links to find the missing entry, since the requested spelling can cross the boundary.
    if (intent === "write" && hasGitWrites() && unavailablePath(error)) {
      await resolveByEntry(path, intent);
    }

    throw error;
  }

  if (!isUtf8(resolved)) {
    throw new AppError("unsupported", "Resolved path is not valid UTF-8");
  }

  return resolved.toString("utf8");
}

export async function resolveAndStatDirectory(
  input: string,
  signal?: AbortSignal,
): Promise<{ path: string; info: BigIntStats }> {
  const path = await realPath(input);

  signal?.throwIfAborted();
  // POSIX realpath may skip a directory's search permission check before a ".." component.
  const lookup = process.platform === "win32" ? path : input;
  const info = await stat(lookup, { bigint: true });

  return { path, info };
}

export function sameObject(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino;
}

export async function containsDirectory(info: BigIntStats, parent: string) {
  for (;;) {
    if (sameObject(info, await stat(parent, { bigint: true }))) {
      return true;
    }

    const next = dirname(parent);

    if (next === parent) {
      return false;
    }

    parent = next;
  }
}

interface EntryLocation {
  parent: string;
  parentInfo: BigIntStats;
  name: string;
}

export function versionOf({ parent, parentInfo, name }: EntryLocation, info: BigIntStats): string {
  const identity = [parent, parentInfo.dev, parentInfo.ino, name, info.dev, info.ino];

  if (info.isDirectory()) {
    // A removed directory's inode can immediately be reused at the same path.
    identity.push(info.birthtimeNs);
  } else {
    identity.push(info.mode, info.size, info.mtimeNs, info.ctimeNs);
  }

  // A separate --replace-version argument cannot start with the "-" used by base64url.
  return createHash("sha256").update(identity.join("\0")).digest("base64");
}

export function checkSourceVersion(
  location: EntryLocation,
  info: BigIntStats,
  version: string,
): void {
  if (versionOf(location, info) !== version) {
    throw new AppError("source_changed", "The selected item has changed. Select it again.");
  }
}

export async function locate(
  root: string,
  path: string,
  intent: "read" | "write" = "read",
): Promise<EntryLocation & { absolute: string }> {
  const absolute = join(root, relativePath(path));
  const parent = await realPath(dirname(absolute), intent);
  const name = basename(absolute);

  return {
    parent,
    name,
    absolute: join(parent, name),
    parentInfo: await stat(parent, { bigint: true }),
  };
}

export async function protectRoot(root: string, path: string, info: BigIntStats) {
  if (
    path === "." ||
    (info.isDirectory() && (await containsDirectory(info, await realPath(root))))
  ) {
    throw new AppError(
      "invalid_argument",
      "Cannot rename, move, or delete the workspace root directory or its ancestors",
    );
  }
}

function entryKind(info: BigIntStats): Entry["kind"] {
  if (info.isDirectory()) {
    return "directory";
  }

  if (info.isFile()) {
    return "file";
  }

  return info.isSymbolicLink() ? "symlink" : "other";
}

export async function readEntry(
  parent: string,
  rawName: Buffer,
  path: string,
  parentInfo?: BigIntStats,
): Promise<Entry> {
  const absolute = Buffer.concat([
    Buffer.from(parent.endsWith("/") ? parent : parent + "/"),
    rawName,
  ]);

  const valid = isUtf8(rawName);
  const info = valid ? await entryInfo(absolute) : await lstat(absolute, { bigint: true });
  const name = rawName.toString("utf8");

  return {
    name,
    ...(valid ? { path } : { path: null, unavailableReason: "invalid_utf8" as const }),
    ...(valid && parentInfo && { version: versionOf({ parent, parentInfo, name }, info) }),
    kind: entryKind(info),
    size: Number(info.size),
    mtime: new Date(Number(info.mtimeMs)).toISOString(),
    ...(info.isSymbolicLink() ? { linkTarget: await readlink(absolute) } : {}),
  };
}

export async function readDirectoryEntry(
  parent: string,
  rawName: Buffer,
  path: string,
  parentInfo?: BigIntStats,
): Promise<Entry> {
  if (process.platform !== "win32" || !isUtf8(rawName)) {
    return readEntry(parent, rawName, path, parentInfo);
  }

  if (parentInfo) {
    try {
      return await readEntry(parent, rawName, path, parentInfo);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;

      if (!code || !["unsupported", "EBUSY", "EACCES", "EPERM"].includes(code)) {
        throw error;
      }
    }
  }

  const name = rawName.toString("utf8");
  const absolute = join(parent, name);
  // Enumeration can read metadata for entries whose attribute handles are locked or denied.
  const info = await windowsNative().directoryEntry(toNamespacedPath(absolute));
  const link = windowsLinkType(info);

  if (link === "unsupported" || parentInfo) {
    return {
      name,
      path: null,
      kind: "other",
      size: info.size,
      mtime: new Date(info.mtimeMs).toISOString(),
      unavailableReason:
        link === "unsupported" ? "unsupported_reparse_point" : "unavailable_metadata",
    };
  }

  let linkTarget: string | undefined;

  if (link) {
    try {
      linkTarget = await readlink(absolute);
    } catch (error) {
      // Node treats volume mount points as directories and rejects readlink with EINVAL.
      if (link !== "junction" || (error as NodeJS.ErrnoException).code !== "EINVAL") {
        throw error;
      }
    }
  }

  let kind: Entry["kind"];

  if (linkTarget !== undefined) {
    kind = "symlink";
  } else if (info.attributes & windowsFileAttributeDirectory) {
    kind = "directory";
  } else {
    kind = "file";
  }

  return {
    name,
    path,
    kind,
    size: info.size,
    mtime: new Date(info.mtimeMs).toISOString(),
    ...(linkTarget !== undefined ? { linkTarget } : {}),
  };
}
