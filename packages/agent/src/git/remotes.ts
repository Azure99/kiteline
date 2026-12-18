import { agentLimits } from "../limits.js";
import { AppError, type GitRemotes, type HeadIdentity, type Repo } from "@kiteline/shared/protocol";
import { gitRead, gitWrite } from "./process.js";
import { commandLine, utf8 } from "./format.js";
import { headIdentity } from "./observe.js";

async function config(repo: Repo, name: string, signal: AbortSignal) {
  const result = await gitRead(repo.rootPath, ["config", "--null", "--get-all", name], signal, {
    allowedCodes: [0, 1],
  });

  return result.code === 0 ? utf8(result.bytes).split("\0").slice(0, -1) : [];
}

export async function remotes(repo: Repo, signal: AbortSignal): Promise<GitRemotes> {
  const result = await gitRead(
    repo.rootPath,
    ["config", "--null", "--get-regexp", "^remote\\."],
    signal,
    { allowedCodes: [0, 1] },
  );

  const entries = new Map<string, { name: string; fetchUrls: string[]; pushUrls: string[] }>();
  const explicitPush = new Set<string>();

  for (const record of utf8(result.bytes).split("\0").slice(0, -1)) {
    const newline = record.indexOf("\n");
    const key = record.slice(0, newline < 0 ? undefined : newline);
    const value = newline < 0 ? "" : record.slice(newline + 1);
    const dot = key.lastIndexOf(".");

    if (dot <= 7) {
      continue;
    }

    const name = key.slice(7, dot);
    const setting = key.slice(dot + 1);

    let entry = entries.get(name);

    if (!entry) {
      entries.set(name, (entry = { name, fetchUrls: [], pushUrls: [] }));
    }

    if (setting === "url") {
      entry.fetchUrls.push(value);
    }

    if (setting === "pushurl") {
      entry.pushUrls.push(value);
    }

    if (setting === "push" || setting === "mirror") {
      explicitPush.add(name);
    }
  }

  for (const entry of entries.values()) {
    const fetchCount = entry.fetchUrls.length;
    const pushCount = entry.pushUrls.length || fetchCount;

    for (const push of [false, true]) {
      const count = push ? pushCount : fetchCount;

      if (!count) {
        continue;
      }

      const urls = await gitRead(
        repo.rootPath,
        ["remote", "get-url", ...(push ? ["--push"] : []), "--all", "--", entry.name],
        signal,
      );

      const text = commandLine(urls.bytes);
      const values = count === 1 ? [text] : text.split("\n");

      if (values.length !== count) {
        throw new AppError(
          "unsupported",
          "View multiple remote URLs containing line breaks in the terminal",
        );
      }

      entry[push ? "pushUrls" : "fetchUrls"] = values;
    }
  }

  const head = await headIdentity(repo.rootPath, signal);
  const branch = head.symbolicRef?.slice("refs/heads/".length);

  const remote = branch
    ? (await config(repo, `branch.${branch}.remote`, signal)).at(-1)
    : undefined;

  let defaultFetchRemote: string | undefined;

  if (remote !== undefined && remote !== null) {
    defaultFetchRemote = remote;
  } else if (entries.size === 1) {
    defaultFetchRemote = entries.keys().next().value;
  } else if (entries.has("origin")) {
    defaultFetchRemote = "origin";
  }

  const defaultPushRemote =
    (branch ? (await config(repo, `branch.${branch}.pushRemote`, signal)).at(-1) : undefined) ??
    (await config(repo, "remote.pushDefault", signal)).at(-1) ??
    defaultFetchRemote;

  const upstreamResult = await gitRead(
    repo.rootPath,
    ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
    signal,
    { allowedCodes: [0, 1, 128] },
  );

  const upstream = upstreamResult.code === 0 ? commandLine(upstreamResult.bytes) : undefined;
  const pushMode = (await config(repo, "push.default", signal)).at(-1) ?? "simple";
  let pushTarget: string | undefined;

  // Report a target only when push.default alone decides it; push refspecs or mirror may not.
  if (branch && defaultPushRemote && !explicitPush.has(defaultPushRemote)) {
    if (pushMode === "current") {
      pushTarget = `${defaultPushRemote}/${branch}`;
    } else if (
      upstream &&
      defaultPushRemote === remote &&
      (pushMode === "upstream" ||
        (pushMode === "simple" && upstream === (remote === "." ? branch : `${remote}/${branch}`)))
    ) {
      pushTarget = upstream;
    }
  }

  const metadata: GitRemotes = {
    remotes: [...entries.values()],
    upstream,
    defaultFetchRemote,
    defaultPushRemote,
    pushTarget,
  };

  if (Buffer.byteLength(JSON.stringify(metadata)) > agentLimits.resultBytes) {
    throw new AppError(
      "limit_exceeded",
      "Remote configuration exceeds the read size limit; view it in the terminal",
    );
  }

  return metadata;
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

export async function syncRemote(
  repo: Repo,
  request:
    | { kind: "fetch"; remote?: string }
    | { kind: "pull" | "push"; expectedHead: HeadIdentity },
  signal: AbortSignal,
) {
  const { kind } = request;

  if (request.kind !== "fetch") {
    const current = await headIdentity(repo.rootPath, signal);

    if (
      current.symbolicRef !== request.expectedHead.symbolicRef ||
      current.oid !== request.expectedHead.oid
    ) {
      throw new AppError(
        "conflict",
        "Current branch or HEAD has changed; refresh before synchronizing",
      );
    }
  }

  const remote = request.kind === "fetch" ? request.remote : undefined;

  if (remote && !(await remotes(repo, signal)).remotes.some((entry) => entry.name === remote)) {
    throw new AppError("conflict", "Remote has changed; refresh");
  }

  return gitWrite(
    repo.rootPath,
    [kind, ...(kind === "push" ? ["--porcelain"] : []), ...(remote ? ["--", remote] : [])],
    signal,
    {
      ...(kind === "pull" ? { env: { GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "false" } } : {}),
    },
  );
}
