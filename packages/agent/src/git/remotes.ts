import { agentLimits } from "../limits.js";
import { AppError, type HeadIdentity, type Repo, type RpcResult } from "@kiteline/shared/protocol";
import { gitRead, gitWrite } from "./process.js";
import { commandLine } from "./format.js";
import { headIdentity } from "./observe.js";

export async function readRemotes(
  repo: Repo,
  signal: AbortSignal,
): Promise<RpcResult<"git.remotes">> {
  const output = await gitRead(repo.rootPath, ["remote"], signal);
  const names = commandLine(output.bytes);
  const result = { remotes: names ? names.split("\n") : [] };

  if (Buffer.byteLength(JSON.stringify(result)) > agentLimits.resultBytes) {
    throw new AppError("limit_exceeded", "Remote list exceeds the read size limit");
  }

  return result;
}

export function expectedHead(value: unknown): HeadIdentity {
  if (
    !value ||
    typeof value !== "object" ||
    !("symbolicRef" in value) ||
    !("oid" in value) ||
    (value.symbolicRef !== null && typeof value.symbolicRef !== "string") ||
    (value.oid !== null && typeof value.oid !== "string")
  ) {
    throw new AppError("invalid_argument", "A complete HEAD identity is required");
  }

  return { symbolicRef: value.symbolicRef, oid: value.oid };
}

async function checkSyncHead(
  repo: Repo,
  expected: HeadIdentity,
  signal: AbortSignal,
): Promise<void> {
  const current = await headIdentity(repo.rootPath, signal);

  if (current.symbolicRef !== expected.symbolicRef || current.oid !== expected.oid) {
    throw new AppError(
      "conflict",
      "Current branch or HEAD has changed; refresh before synchronizing",
    );
  }
}

async function checkAutoSetupEligibility(
  repo: Repo,
  branch: string | null,
  signal: AbortSignal,
): Promise<boolean> {
  if (!branch?.startsWith("refs/heads/")) {
    return false;
  }

  const configNotFound: number = 1;

  try {
    // A failed or cancelled lookup must not leave another Git process running outside the queue.
    const { bytes: tracking } = await gitRead(
      repo.rootPath,
      ["for-each-ref", "--format=%(refname)%00%(upstream)%00%(push:remotename)", "--", branch],
      signal,
    );

    const [matched, upstream, pushRemote] = commandLine(tracking).split("\0");

    if (matched !== branch || upstream !== "") {
      return false;
    }

    const { code } = await gitRead(
      repo.rootPath,
      ["config", "--get", "push.autoSetupRemote"],
      signal,
      {
        allowedCodes: [0, configNotFound],
      },
    );

    if (code !== configNotFound) {
      return false;
    }

    const { remotes } = await readRemotes(repo, signal);
    const [remote] = remotes;

    if (!remote || remotes.length !== 1) {
      return false;
    }

    // With no explicit push target, Git can select the sole remote itself.
    if (pushRemote !== "" && pushRemote !== remote) {
      return false;
    }

    const { bytes } = await gitRead(
      repo.rootPath,
      ["remote", "get-url", "--push", "--all", "--", remote],
      signal,
    );

    const pushUrl: string = commandLine(bytes);

    return pushUrl !== "" && !pushUrl.includes("\n");
  } catch {
    signal.throwIfAborted();

    // An inconclusive lookup must not prevent the user's normal push.
    return false;
  }
}

export async function syncRemote(
  repo: Repo,
  request:
    | { kind: "fetch"; remote?: string }
    | { kind: "pull" | "push"; expectedHead: HeadIdentity },
  signal: AbortSignal,
): Promise<RpcResult<"git.fetch" | "git.pull" | "git.push">> {
  if (request.kind === "fetch") {
    const { remote } = request;

    if (remote && !(await readRemotes(repo, signal)).remotes.includes(remote)) {
      throw new AppError("conflict", "Remote has changed; refresh");
    }

    return gitWrite(repo.rootPath, remote ? ["fetch", "--", remote] : ["fetch"], signal);
  }

  const autoSetup: boolean =
    request.kind === "push" &&
    (await checkAutoSetupEligibility(repo, request.expectedHead.symbolicRef, signal));

  await checkSyncHead(repo, request.expectedHead, signal);

  if (request.kind === "pull") {
    return gitWrite(repo.rootPath, [request.kind], signal, {
      env: { GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "false" },
    });
  }

  const override: string[] = autoSetup ? ["-c", "push.autoSetupRemote=true"] : [];

  return gitWrite(repo.rootPath, [...override, "push", "--porcelain"], signal);
}
