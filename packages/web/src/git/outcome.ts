import type { GitWriteFailure, GitWriteMethod, Outcome } from "@kiteline/shared/protocol";
import { ApiError } from "@kiteline/shared/protocol/client";

export interface GitOutcome {
  method: GitWriteMethod;
  outcome?: Outcome;
  error?: Error;
  result?: unknown;
}

export function gitFileUpdateWarning({ outcome, result }: GitOutcome): boolean {
  if (outcome !== "succeeded" || !result || typeof result !== "object") {
    return false;
  }

  if (!("stderr" in result) || typeof result.stderr !== "string") {
    return false;
  }

  // Git can exit successfully after failing to replace a file. Remote hooks and local
  // maintenance of .git objects can print the same diagnostic without touching the worktree.
  return result.stderr.split(/[\r\n]/).some((line: string): boolean => {
    if (line.startsWith("remote:") || /(?:^|[\s"'/\\])\.git[/\\]/i.test(line)) {
      return false;
    }

    return /\bunable to (?:unlink|create (?:file|symlink)|write file)\b/.test(line);
  });
}

export function knownWriteResult(error: unknown): GitWriteFailure {
  const result: unknown = error instanceof ApiError ? error.result : undefined;

  if (!result || typeof result !== "object") {
    return {};
  }

  const known: GitWriteFailure = {};

  if ("commitOid" in result && typeof result.commitOid === "string") {
    known.commitOid = result.commitOid;
  }

  if ("changedPaths" in result && Array.isArray(result.changedPaths)) {
    known.changedPaths = result.changedPaths.filter(
      (path): path is string => typeof path === "string",
    );
  }

  if ("stdout" in result && typeof result.stdout === "string") {
    known.stdout = result.stdout;
  }

  if ("stderr" in result && typeof result.stderr === "string") {
    known.stderr = result.stderr;
  }

  known.headUnchanged = "headUnchanged" in result && result.headUnchanged === true;
  known.truncated = "truncated" in result && result.truncated === true;

  return known;
}
