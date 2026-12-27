import type { BigIntStats } from "node:fs";
import { posix } from "node:path";
import { AppError, type CopyTarget } from "@kiteline/shared/protocol";
import { rejectReservedTarget } from "./publish.js";
import { entryInfo, locate, logicalPath, readEntry, sameObject, versionOf } from "./paths.js";

export async function locateWritableTarget(
  root: string,
  path: string,
  expected?: Awaited<ReturnType<typeof locate>>,
): ReturnType<typeof locate> {
  const current = await locate(root, path, "write");

  rejectReservedTarget(current.absolute);

  if (
    expected &&
    (current.parent !== expected.parent || !sameObject(current.parentInfo, expected.parentInfo))
  ) {
    throw new AppError("conflict", "Target parent directory has changed");
  }

  return current;
}

export async function checkTarget(
  target: Awaited<ReturnType<typeof locate>>,
  item: CopyTarget,
  source?: BigIntStats,
): Promise<BigIntStats | undefined> {
  let info: BigIntStats;

  try {
    info = await entryInfo(target.absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }

    if (item.collision === "replace") {
      throw new AppError("conflict", "The confirmed target no longer exists", {
        path: item.targetPath,
      });
    }

    return;
  }

  const directoryConflict = source?.isDirectory() || info.isDirectory();

  if (
    item.collision === "replace" &&
    !directoryConflict &&
    versionOf(target, info) === item.expectedTargetVersion
  ) {
    return info;
  }

  let path = item.targetPath;
  let name = target.name;

  // A create request keeps the requested spelling until it collides with an existing entry.
  if (path !== ".") {
    name = await logicalPath(target.parent, name);
    path = posix.join(posix.dirname(path), name);
  }

  throw new AppError(
    "conflict",
    directoryConflict
      ? "Directories cannot be replaced or merged"
      : "Target already exists or has changed",
    {
      path,
      current: {
        entry: await readEntry(target.parent, Buffer.from(name), path),
        targetVersion: versionOf({ ...target, name }, info),
      },
    },
  );
}
