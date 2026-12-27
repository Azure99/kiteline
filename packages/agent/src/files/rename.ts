import { spawn } from "node:child_process";
import { resolve, toNamespacedPath } from "node:path";
import { rename } from "node:fs/promises";
import { getSystemErrorName } from "node:util";
import { OperationError } from "@kiteline/shared/protocol";
import { nativeDirectory } from "@kiteline/shared/node/paths";
import { windowsNative } from "@kiteline/shared/windows/native";
import { rejectReservedTarget } from "./publish.js";

const helper = resolve(nativeDirectory, "bin/rename-noreplace");

// A separate existence check cannot prevent rename from overwriting a concurrently created target.
// The caller holds the publication lock until close; a started rename cannot be cancelled.
export async function renameEntry(
  source: string,
  target: string,
  { replace }: { replace: boolean },
): Promise<void> {
  rejectReservedTarget(source);
  rejectReservedTarget(target);

  if (process.platform === "win32") {
    await windowsNative().renameFile(toNamespacedPath(source), toNamespacedPath(target), replace);
  } else if (replace) {
    await rename(source, target);
  } else {
    await renameNoReplace(source, target);
  }
}

function renameNoReplace(source: string, target: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(helper, [source, target], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";

    child.stderr.on("data", (data: Buffer) => {
      stderr += data.toString();
    });

    child.on("error", reject);

    child.on("close", (code) => {
      if (code === 0) {
        return resolve();
      }

      if (code === 1 && /^\d+\n$/.test(stderr)) {
        const errno = -Number(stderr.trim());
        const code = getSystemErrorName(errno);

        return reject(Object.assign(new Error(`${code}: ${source} -> ${target}`), { code }));
      }

      reject(
        new OperationError(
          "io_error",
          "File publication result is unconfirmed; refresh to verify",
          "unknown",
        ),
      );
    });
  });
}
