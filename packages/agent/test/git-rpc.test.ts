import { afterEach, assert, beforeEach, expect, test, vi } from "vitest";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { WebSocket, WebSocketServer } from "ws";
import {
  AppError,
  appVersion,
  OperationError,
  errorReply,
  record,
  string,
  type FileProgress,
  type KitelineError,
  type RepoDiscovery,
  type GitReview,
  type GitStatus,
  type RpcParams,
  type RpcResult,
  type SavedFile,
  type Workspace,
} from "@kiteline/shared/protocol";
import { Agent } from "../src/agent.js";
import { agentLimits } from "../src/limits.js";
import { readWorkspaceFile } from "../src/files/read.js";
import { TextFiles } from "../src/files/save.js";
import { BinaryFiles } from "../src/files/upload.js";
import { defaultAgentLimits, privateDirectory, type AgentConfig } from "../src/config.js";
import { Repositories } from "../src/git/repos.js";
import { gitProgressError } from "../src/git/process.js";
import { testConfig } from "./support/config.js";
import { listFileSource } from "./support/file-source.js";
import { gitRepoFixture, isolateGitEnvironment, selectChanges } from "./support/git.js";

const cleanups: (() => Promise<unknown>)[] = [];
const exec = promisify(execFile);

beforeEach(async () => {
  const home = await isolateGitEnvironment();

  cleanups.push(() => rm(home, { recursive: true, force: true }));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }

  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function setup(
  options: { server?: string; limits?: Partial<AgentConfig["limits"]> } = {},
): Promise<{
  data: string;
  root: string;
  cli: (...args: string[]) => Promise<string>;
  agent: Agent;
  signal: AbortSignal;
  params: { workspaceId: string; repoId: string };
}> {
  const data = await mkdtemp(join(tmpdir(), "kiteline-git-rpc-"));

  cleanups.push(() => rm(data, { recursive: true, force: true }));
  const root = join(data, "workspace");

  await mkdir(root);
  const run = await gitRepoFixture(root);
  const cli = async (...args: string[]) => (await run(...args)).stdout;

  await writeFile(join(root, "file.txt"), "original\n");
  await cli("add", "file.txt");
  await cli("commit", "-m", "base");
  const config = testConfig(join(data, "state"), { limits: options.limits });

  for (const path of [config.dataDir, config.runDir]) {
    await privateDirectory(path);
  }

  const agent = new Agent(config, {
    deviceId: "test",
    deviceToken: "test",
    server: options.server ?? "https://localhost",
  });

  cleanups.push(() => agent.close());
  const workspace = await agent.metadata.add(root);
  const signal = new AbortController().signal;

  const found = (await agent.dispatch(
    "repos.discover",
    { workspaceId: workspace.id },
    signal,
  )) as RepoDiscovery;

  expect(found.complete).toBe(true);
  expect(found.repos).toHaveLength(1);
  const params = { workspaceId: workspace.id, repoId: found.repos[0]!.id };

  return { data, root, cli, agent, signal, params };
}

async function indexRequest(
  agent: Agent,
  params: { workspaceId: string; repoId: string },
  action: "stage" | "unstage",
  paths: string[],
): Promise<RpcParams<"git.stage">> {
  const page = await agent.dispatch("git.status", params, new AbortController().signal);

  return { ...params, expectedChanges: Object.fromEntries(selectChanges(page, paths, action)) };
}

test.each([
  { method: "git.pull", remote: "missing" },
  { method: "git.pull", remote: 42 },
  { method: "git.push", remote: "missing" },
  { method: "git.push", remote: 42 },
] as const)(
  "$method dispatch ignores undeclared remote $remote and uses the configured upstream",
  async ({ method, remote }) => {
    const { data, root, cli, agent, signal, params } = await setup();
    const bare = join(data, "origin.git");

    await cli("clone", "--bare", root, bare);
    await cli("remote", "add", "origin", bare);
    await cli("push", "-u", "origin", "main");
    const source = method === "git.pull" ? join(data, "other") : root;

    if (method === "git.pull") {
      await cli("clone", bare, source);
      await cli("-C", source, "config", "user.name", "Other");
      await cli("-C", source, "config", "user.email", "other@example.test");
    }

    const contents = `${method} ${remote}\n`;

    await writeFile(join(source, "file.txt"), contents);
    await cli("-C", source, "commit", "-am", "synchronize change");
    const commitOid = await cli("-C", source, "rev-parse", "HEAD");

    if (method === "git.pull") {
      await cli("-C", source, "push");
    }

    const before = (await agent.dispatch("git.status", params, signal)) as GitStatus;

    await agent.dispatch(method, { ...params, remote, expectedHead: before.head }, signal);
    const destination = method === "git.pull" ? root : bare;

    expect(await cli("-C", destination, "rev-parse", "main")).toBe(commitOid);
    expect(await cli("-C", destination, "show", "main:file.txt")).toBe(contents);
    if (method === "git.pull") {
      expect(await readFile(join(root, "file.txt"), "utf8")).toBe(contents);
    }
  },
);

test("fetch dispatch selects the requested remote and rejects stale names and wrong types", async () => {
  const { data, root, cli, agent, signal, params } = await setup();
  const origin = join(data, "origin.git");

  await cli("clone", "--bare", root, origin);
  await cli("remote", "add", "origin", origin);
  await cli("push", "-u", "origin", "main");
  const baseOid = (await cli("rev-parse", "HEAD")).trim();

  await cli("commit", "--allow-empty", "-m", "selected remote only");
  const selectedOid = (await cli("rev-parse", "HEAD")).trim();
  const selected = join(data, "selected.git");

  await cli("clone", "--bare", root, selected);
  await cli("reset", "--hard", baseOid);
  await cli("remote", "add", "selected", selected);
  await agent.dispatch("git.fetch", { ...params, remote: "selected" }, signal);
  expect((await cli("rev-parse", "selected/main")).trim()).toBe(selectedOid);
  expect((await cli("rev-parse", "origin/main")).trim()).toBe(baseOid);
  await cli("remote", "remove", "selected");

  await expect(
    agent.dispatch("git.fetch", { ...params, remote: "selected" }, signal),
  ).rejects.toMatchObject({ code: "conflict" });

  await expect(
    agent.dispatch("git.fetch", { ...params, remote: 42 }, signal),
  ).rejects.toMatchObject({ code: "invalid_argument" });
});

test("Git path RPCs reject unpaired surrogates without changing a legal replacement-character entry", async () => {
  const { root, cli, agent, signal, params } = await setup();

  await writeFile(join(root, "\uFFFD"), "legal Unicode contents\n");
  const index = await cli("ls-files", "--stage", "-z");

  for (const path of ["\uD800", "\uDC00"]) {
    await expect(
      agent.dispatch("git.stage", { ...params, expectedChanges: { [path]: "token" } }, signal),
    ).rejects.toMatchObject({
      code: "invalid_argument",
    });
  }

  expect(await cli("ls-files", "--stage", "-z")).toBe(index);
  expect(await readFile(join(root, "\uFFFD"), "utf8")).toBe("legal Unicode contents\n");
});

test("staging and discard reject an unfinished upload by identity until publication", async () => {
  const { root, cli, agent, signal, params } = await setup();
  const uploads = new BinaryFiles(agent.config, agent.metadata);
  const draft = Buffer.from("Tentative agenda\n");
  const update = Buffer.from("Wednesday confirmed\n");
  const size = draft.length + update.length;
  const createOnly = true;

  const upload = await uploads.prepare(
    params.workspaceId,
    "agenda",
    size,
    createOnly,
    undefined,
    signal,
  );

  try {
    await upload.temporary.write(draft, signal);
    const page = await agent.dispatch("git.status", params, signal);
    const temporary = page.entries[0]?.path;

    assert(temporary);
    await link(join(root, temporary), join(root, "working-copy"));
    await writeFile(join(root, "file.txt"), "unrelated edit\n");
    const paths = ["file.txt", "working-copy"];
    const stage = await indexRequest(agent, params, "stage", paths);

    await expect(agent.dispatch("git.stage", stage, signal)).rejects.toMatchObject({
      code: "busy",
    });

    expect(await cli("diff", "--cached", "--name-only")).toBe("");

    await expect(
      agent.dispatch("git.review", { ...params, paths: [temporary], scope: "worktree" }, signal),
    ).rejects.toMatchObject({ code: "busy" });

    await upload.temporary.write(update, signal);
    await uploads.save(upload, signal);
    const saved = await indexRequest(agent, params, "stage", ["agenda"]);

    await agent.dispatch("git.stage", saved, signal);
    expect(await cli("show", ":agenda")).toBe(Buffer.concat([draft, update]).toString());
  } finally {
    await upload.temporary.dispose();
  }
});

test("an upload cancelled after close stays busy until its temporary file is cleaned up", async () => {
  const { root, cli, agent, signal, params } = await setup();
  const uploads = new BinaryFiles(agent.config, agent.metadata);
  const body = Buffer.from("Meeting notes\n");
  const createOnly = true;

  const upload = await uploads.prepare(
    params.workspaceId,
    "notes",
    body.length,
    createOnly,
    undefined,
    signal,
  );

  try {
    await upload.temporary.write(body, signal);
    const page = await agent.dispatch("git.status", params, signal);
    const temporary = page.entries[0]?.path;

    assert(temporary);
    await link(join(root, temporary), join(root, "copy"));
    const controller = new AbortController();
    const handle = upload.temporary.handle;
    const close = handle.close.bind(handle);

    vi.spyOn(handle, "close").mockImplementationOnce(async () => {
      await close();
      controller.abort(new AppError("cancelled", "Upload cancelled"));
    });

    await expect(uploads.save(upload, controller.signal)).rejects.toMatchObject({
      code: "cancelled",
    });

    const stage = await indexRequest(agent, params, "stage", [temporary]);

    await expect(agent.dispatch("git.stage", stage, signal)).rejects.toMatchObject({
      code: "busy",
    });

    expect(await cli("diff", "--cached", "--name-only")).toBe("");
  } finally {
    await upload.temporary.dispose();
  }

  const retained = await indexRequest(agent, params, "stage", ["copy"]);

  await agent.dispatch("git.stage", retained, signal);
  expect(await cli("show", ":copy")).toBe(body.toString());
});

// On Windows the first marker from a Git script can miss the default one-second poll.
const gitScriptStartup: { timeout: number } | undefined =
  process.platform === "win32" ? { timeout: 3_000 } : undefined;

async function waitForGitMarker(
  path: string,
  startup: { timeout: number } | undefined = gitScriptStartup,
): Promise<void> {
  await vi.waitFor(() => readFile(path), startup);
}

const pauseFilter = `touch .git/filter-paused
while test ! -f ../resume; do
  sleep 0.05
done
cat`;

// On a cold Windows host the first clean filter can take over eight seconds
// to reach its marker. Leave time for the worktree checks and for Git to exit.
const stagingFilterStartup: { timeout: number } | undefined =
  process.platform === "win32" ? { timeout: 15_000 } : undefined;

const stagingTestTimeoutMs: number | undefined = process.platform === "win32" ? 30_000 : undefined;

test(
  "staging protects the whole worktree until Git finishes",
  async (): Promise<void> => {
    const { data, root, cli, agent, signal, params } = await setup();
    const { workspaceId } = params;
    const parent = await agent.metadata.add(data);

    await rm(join(root, "file.txt"));
    await writeFile(join(root, "draft"), "private notes\n");
    await writeFile(join(root, "agenda"), "meeting\n");
    await writeFile(join(root, ".gitattributes"), "agenda filter=pause\n");
    await cli("config", "filter.pause.clean", pauseFilter);

    const request = await indexRequest(agent, params, "stage", ["agenda", "file.txt"]);
    const agenda = await listFileSource(agent, workspaceId, "agenda");
    const source = await listFileSource(agent, workspaceId, "draft");

    const renameDraft = (): Promise<RpcResult<"files.rename">> =>
      agent.dispatch("files.rename", { workspaceId, source, newName: "file.txt" }, signal);

    const worktree = await listFileSource(agent, parent.id, basename(root));
    let movingWorktree: Promise<unknown> | undefined;

    const staging = agent.dispatch("git.stage", request, signal, ({ phase }) => {
      if (phase === "running") {
        movingWorktree = agent.dispatch(
          "files.rename",
          { workspaceId: parent.id, source: worktree, newName: "archive" },
          signal,
        );
      }
    });

    try {
      await Promise.race([
        staging,
        waitForGitMarker(join(root, ".git/filter-paused"), stagingFilterStartup),
      ]);

      await expect(movingWorktree).rejects.toMatchObject({ code: "busy" });
      await expect(renameDraft()).rejects.toMatchObject({ code: "busy" });

      await expect(
        agent.dispatch("files.create", { workspaceId, path: "note", kind: "file" }, signal),
      ).rejects.toMatchObject({ code: "busy", details: { waitingFor: "git.stage" } });

      await expect(
        agent.dispatch("files.delete", { workspaceId, items: [agenda] }, signal),
      ).rejects.toMatchObject({ code: "busy" });
    } finally {
      await writeFile(join(data, "resume"), "");
      await staging;
    }

    expect(await cli("ls-files")).toBe("agenda\n");
    expect(await cli("show", ":agenda")).toBe("meeting\n");
    await renameDraft();
    expect(await readFile(join(root, "file.txt"), "utf8")).toBe("private notes\n");
  },
  stagingTestTimeoutMs,
);

async function saveText(
  agent: Agent,
  workspaceId: string,
  path: string,
  update: Buffer,
  signal: AbortSignal,
): Promise<SavedFile> {
  const root = agent.metadata.workspace(workspaceId).path;
  const files = new TextFiles(agent.config, agent.metadata);
  const current = await readWorkspaceFile(root, path, "text", agent.config.limits, signal);

  await current.finish();
  const createOnly = false;

  const item = await files.prepare(
    workspaceId,
    path,
    update.length,
    createOnly,
    current.meta.revision,
    signal,
  );

  try {
    await item.temporary.write(update, signal);

    return await files.save(item, signal);
  } finally {
    await item.temporary.dispose();
  }
}

const pauseUpload = `touch ../fetch-paused
while test ! -f ../resume-fetch; do
  sleep 0.05
done
git-upload-pack`;

async function startPausedPull(fixture: Awaited<ReturnType<typeof setup>>): Promise<
  Awaited<ReturnType<typeof setup>> & {
    remoteHead: string;
    pulling: Promise<RpcResult<"git.pull">>;
    resume: () => Promise<void>;
  }
> {
  const { data, root, cli, agent, params, signal } = fixture;
  const upstream = join(data, "upstream");

  await cli("clone", root, upstream);
  await cli("remote", "add", "origin", upstream);
  await cli("config", "branch.main.remote", "origin");
  await cli("config", "branch.main.merge", "refs/heads/main");
  await cli("config", "remote.origin.uploadpack", pauseUpload);
  await writeFile(join(upstream, "file.txt"), "upstream\n");

  await cli(
    "-C",
    upstream,
    "-c",
    "user.name=Peer",
    "-c",
    "user.email=peer@example.test",
    "commit",
    "-am",
    "upstream",
  );

  const remoteHead = await cli("-C", upstream, "rev-parse", "HEAD");
  const { head } = await agent.dispatch("git.status", params, signal);
  const pulling = agent.dispatch("git.pull", { ...params, expectedHead: head }, signal);
  const resume = (): Promise<void> => writeFile(join(data, "resume-fetch"), "");

  cleanups.push(async (): Promise<void> => {
    await resume();
    await pulling.catch(() => undefined);
  });

  await Promise.race([pulling, waitForGitMarker(join(data, "fetch-paused"))]);

  return { ...fixture, remoteHead, pulling, resume };
}

test("pull blocks writes during fetch and releases the worktree after checkout", async (): Promise<void> => {
  const { agent, params, root, cli, signal, remoteHead, pulling, resume } = await startPausedPull(
    await setup(),
  );

  const { workspaceId } = params;
  const source = await listFileSource(agent, workspaceId, "file.txt");
  const saved = Buffer.from("local draft\n");

  const create = (): Promise<RpcResult<"files.create">> =>
    agent.dispatch("files.create", { workspaceId, path: "draft", kind: "file" }, signal);

  const blocked = { code: "busy", details: { waitingFor: "git.pull" } };

  await expect(saveText(agent, workspaceId, source.path, saved, signal)).rejects.toMatchObject(
    blocked,
  );

  await expect(create()).rejects.toMatchObject(blocked);

  await expect(
    agent.dispatch("files.rename", { workspaceId, source, newName: "notes" }, signal),
  ).rejects.toMatchObject(blocked);

  const uploads = new BinaryFiles(agent.config, agent.metadata);
  const createOnly = true;

  await expect(
    uploads.prepare(workspaceId, "notes", saved.length, createOnly, undefined, signal),
  ).rejects.toMatchObject(blocked);

  await expect(
    uploads.prepareAttachment(workspaceId, "notes", saved.length, signal),
  ).rejects.toMatchObject(blocked);

  const items = [{ source, targetPath: "notes", collision: "error" as const }];
  const batch = { ...blocked, result: { items: [{ outcome: "failed", error: blocked }] } };

  await expect(agent.dispatch("files.copy", { workspaceId, items }, signal)).rejects.toMatchObject(
    batch,
  );

  await expect(agent.dispatch("files.move", { workspaceId, items }, signal)).rejects.toMatchObject(
    batch,
  );

  await expect(
    agent.dispatch("files.delete", { workspaceId, items: [source] }, signal),
  ).rejects.toMatchObject(batch);

  await resume();
  await pulling;
  expect(await cli("rev-parse", "HEAD")).toBe(remoteHead);
  expect(await readFile(join(root, source.path), "utf8")).toBe("upstream\n");
  await create();
});

test("writes still name the pull after checkout removes files and directories", async (): Promise<void> => {
  const fixture = await setup();
  const { root, data, cli, agent, params, signal } = fixture;
  const { workspaceId } = params;
  const files = new TextFiles(agent.config, agent.metadata);
  const uploads = new BinaryFiles(agent.config, agent.metadata);
  const edit = Buffer.from("unsaved notes");
  const createOnly = false;
  const newUpload = true;

  await mkdir(join(root, "notes"));
  await writeFile(join(root, "notes/today"), "review");
  await cli("add", "notes");
  await cli("commit", "-m", "Add meeting notes");
  const source = await listFileSource(agent, workspaceId, "notes/today");
  const current = await readWorkspaceFile(root, "file.txt", "text", agent.config.limits, signal);

  await current.finish();

  const save = (): ReturnType<TextFiles["prepare"]> =>
    files.prepare(workspaceId, "file.txt", edit.length, createOnly, current.meta.revision, signal);

  const prepared = await save();
  const hook = join(root, ".git/hooks/post-merge");

  try {
    await writeFile(
      hook,
      `#!/bin/sh
touch ../checked-out
while test ! -f ../finish-merge; do
  sleep 0.05
done
`,
    );

    await chmod(hook, 0o755);
    const { resume, pulling } = await startPausedPull(fixture);
    const upstream = join(data, "upstream");

    await cli("-C", upstream, "rm", "-r", "file.txt", "notes");

    await cli(
      "-C",
      upstream,
      "-c",
      "user.name=Peer",
      "-c",
      "user.email=peer@example.test",
      "commit",
      "-m",
      "Remove old files",
    );

    await resume();
    await Promise.race([pulling, waitForGitMarker(join(data, "checked-out"))]);

    const blocked = { code: "busy", details: { waitingFor: "git.pull" } };

    await expect(save()).rejects.toMatchObject(blocked);
    await prepared.temporary.write(edit, signal);
    await expect(files.save(prepared, signal)).rejects.toMatchObject(blocked);

    await expect(
      uploads.prepare(workspaceId, "notes/new", edit.length, newUpload, undefined, signal),
    ).rejects.toMatchObject(blocked);

    await expect(
      agent.dispatch("files.create", { workspaceId, path: "notes/new", kind: "file" }, signal),
    ).rejects.toMatchObject(blocked);

    await expect(
      agent.dispatch("files.rename", { workspaceId, source, newName: "later" }, signal),
    ).rejects.toMatchObject(blocked);

    await expect(
      agent.dispatch("files.delete", { workspaceId, items: [source] }, signal),
    ).rejects.toMatchObject(blocked);

    const items = [{ source, targetPath: "later", collision: "error" as const }];

    await expect(
      agent.dispatch("files.copy", { workspaceId, items }, signal),
    ).rejects.toMatchObject(blocked);

    await expect(
      agent.dispatch("files.move", { workspaceId, items }, signal),
    ).rejects.toMatchObject(blocked);

    await writeFile(join(data, "finish-merge"), "");
    await pulling;
    await expect(save()).rejects.toMatchObject({ code: "conflict" });
  } finally {
    await writeFile(join(data, "finish-merge"), "");
    await prepared.temporary.dispose();
  }
});

test("an upload approved before a pull cannot publish during the pull", async () => {
  const fixture = await setup();
  const { agent, params, signal, root } = fixture;
  const uploads = new BinaryFiles(agent.config, agent.metadata);
  const body = Buffer.from("notes");
  const createOnly = true;

  const upload = await uploads.prepare(
    params.workspaceId,
    "notes",
    body.length,
    createOnly,
    undefined,
    signal,
  );

  try {
    const { resume, pulling } = await startPausedPull(fixture);

    await upload.temporary.write(body, signal);

    await expect(uploads.save(upload, signal)).rejects.toMatchObject({
      code: "busy",
      details: { waitingFor: "git.pull" },
    });

    await expect(readFile(join(root, "notes"))).rejects.toMatchObject({ code: "ENOENT" });

    await resume();
    await pulling;
  } finally {
    await upload.temporary.dispose();
  }
});

test("a pull cancelled during verification holds its reservation without starting Git", async (): Promise<void> => {
  const { agent, params, signal } = await setup();
  const controller = new AbortController();
  const ownerEvents: FileProgress[] = [];
  const waitingEvents: FileProgress[] = [];
  let release!: () => void;

  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const verify = Repositories.prototype.verifyAndRemember;

  vi.spyOn(Repositories.prototype, "verifyAndRemember").mockImplementationOnce(async function (
    this: Repositories,
    ...args: Parameters<Repositories["verifyAndRemember"]>
  ): ReturnType<Repositories["verifyAndRemember"]> {
    await gate;

    return verify.call(this, ...args);
  });

  const execute = vi.fn(async (): Promise<void> => {});

  const pull = agent.gitWrites.run(
    {
      ...params,
      method: "git.pull",
      scope: "worktree",
      admission: controller.signal,
      progress: (event) => ownerEvents.push(event),
    },
    execute,
  );

  const next = agent.gitWrites.run(
    {
      ...params,
      method: "git.commit",
      scope: "entry",
      admission: signal,
      progress: (event) => waitingEvents.push(event),
    },
    async () => {},
  );

  const create = (): Promise<RpcResult<"files.create">> =>
    agent.dispatch(
      "files.create",
      { workspaceId: params.workspaceId, path: "draft", kind: "file" },
      signal,
    );

  try {
    await expect(create()).rejects.toMatchObject({
      code: "busy",
      details: { waitingFor: "git.pull" },
    });

    controller.abort(new AppError("cancelled", "Cancel before pull starts"));
    expect(ownerEvents.at(-1)).toEqual({ phase: "queued" });
    expect(waitingEvents.at(-1)).toEqual({ phase: "queued", waitingFor: "git.pull" });

    await expect(create()).rejects.toMatchObject({
      code: "busy",
      details: { waitingFor: "git.pull" },
    });
  } finally {
    release();
    await Promise.allSettled([pull, next]);
  }

  await expect(pull).rejects.toMatchObject({ code: "cancelled" });
  expect(execute).not.toHaveBeenCalled();
  await next;
});

test("waiting writes and file errors follow a stopping pull and the next queued operation", async () => {
  const { agent, params, signal } = await setup();
  const controller = new AbortController();
  const pullEvents: FileProgress[] = [];
  const waitingEvents: FileProgress[] = [];
  let release!: () => void;

  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const pull = agent.gitWrites.run(
    {
      ...params,
      method: "git.pull",
      scope: "worktree",
      admission: controller.signal,
      progress: (event) => pullEvents.push(event),
    },
    () => gate,
  );

  const next = agent.gitWrites.run(
    { ...params, method: "git.commit", scope: "entry", admission: signal },
    async () => {},
  );

  const trailing = agent.gitWrites.run(
    {
      ...params,
      method: "git.stage",
      scope: "worktree",
      admission: signal,
      progress: (event) => waitingEvents.push(event),
    },
    async () => {},
  );

  try {
    await expect.poll(() => pullEvents.at(-1)?.phase).toBe("running");
    expect(waitingEvents.at(-1)).toEqual({ phase: "queued", waitingFor: "git.pull" });
    controller.abort(new AppError("timeout", "Pull timed out"));
    expect(pullEvents.at(-1)).toEqual({ phase: "running" });
    expect(waitingEvents.at(-1)).toEqual({ phase: "queued", waitingFor: "git.pull" });

    await expect(
      agent.dispatch(
        "files.create",
        { workspaceId: params.workspaceId, path: "draft", kind: "file" },
        signal,
      ),
    ).rejects.toMatchObject({ code: "busy", details: { waitingFor: "git.pull" } });
  } finally {
    release();
    await Promise.all([pull, next, trailing]);
  }

  expect(waitingEvents).toContainEqual({ phase: "queued", waitingFor: "git.commit" });
  expect(waitingEvents.at(-1)).toEqual({ phase: "running" });
});

test.skipIf(process.platform === "win32")(
  "pull blocks a save through a symbolic link to the worktree",
  async (): Promise<void> => {
    const { agent, data, root, signal, pulling, resume } = await startPausedPull(await setup());
    const parent = await agent.metadata.add(data);
    const saved = Buffer.from("saved through a link\n");

    await symlink(join(root, "file.txt"), join(data, "linked"));

    await expect(saveText(agent, parent.id, "linked", saved, signal)).rejects.toMatchObject({
      code: "busy",
    });

    await resume();
    await pulling;
    expect(await readFile(join(root, "file.txt"), "utf8")).toBe("upstream\n");
  },
);

test("a pull ignores sibling saves and reserves its own worktree for checkout", async (): Promise<void> => {
  const { agent, data, params, root, cli, signal, remoteHead, pulling, resume } =
    await startPausedPull(await setup());

  const { workspaceId } = params;
  const parent = await agent.metadata.add(data);
  const worktree = await listFileSource(agent, parent.id, basename(root));

  await expect(
    agent.dispatch(
      "files.rename",
      { workspaceId: parent.id, source: worktree, newName: "archive" },
      signal,
    ),
  ).rejects.toMatchObject({ code: "busy" });

  const siblingRoot = root + "-sibling";
  const notes = Buffer.from("notes\n");

  await cli("worktree", "add", "--detach", siblingRoot, "HEAD");
  await writeFile(join(siblingRoot, "notes"), "");
  const sibling = await agent.metadata.add(siblingRoot);

  await saveText(agent, sibling.id, "notes", notes, signal);
  await writeFile(join(root, "notes"), notes);
  await writeFile(join(root, ".gitattributes"), "file.txt filter=pause\n");
  await cli("config", "filter.pause.smudge", pauseFilter);

  try {
    await resume();
    await Promise.race([pulling, waitForGitMarker(join(root, ".git/filter-paused"))]);

    await expect(
      saveText(agent, workspaceId, "notes", Buffer.from("later"), signal),
    ).rejects.toMatchObject({
      code: "busy",
    });
  } finally {
    await writeFile(join(data, "resume"), "");
  }

  await pulling;
  expect(await cli("rev-parse", "HEAD")).toBe(remoteHead);
  expect(await readFile(join(root, "file.txt"), "utf8")).toBe("upstream\n");
  expect(await readFile(join(root, "notes"))).toEqual(notes);
});

test("discard protects the whole worktree during restoration", async ({ signal }) => {
  const { data, root, cli, agent, params } = await setup();
  const parent = await agent.metadata.add(data);
  const { workspaceId } = params;
  const update = Buffer.from("Wednesday confirmed\n");
  const save = (): Promise<SavedFile> => saveText(agent, workspaceId, "file.txt", update, signal);

  await mkdir(join(root, "notes"));
  await writeFile(join(root, "notes/minutes"), "minutes\n");
  await writeFile(join(root, "agenda"), "agenda\n");
  await cli("add", "agenda", "notes");
  await cli("commit", "-m", "Record agenda and minutes");
  await rename(join(root, "notes"), join(root, "draft"));
  await writeFile(join(root, "draft/minutes"), update);
  await writeFile(join(root, "file.txt"), "tentative\n");
  await writeFile(join(root, "agenda"), "revised\n");
  await writeFile(join(root, ".gitattributes"), "agenda filter=pause\n");

  await cli("config", "filter.pause.smudge", pauseFilter);

  const source = await listFileSource(agent, workspaceId, "draft");
  const paths = ["agenda", "file.txt", "notes/minutes"];
  const selection = { ...params, paths, scope: "worktree" };
  const review = await agent.dispatch("git.review", selection, signal);

  const restoring = agent.dispatch(
    "git.discard",
    { ...selection, reviewToken: review.reviewToken },
    signal,
  );

  try {
    await Promise.race([restoring, waitForGitMarker(join(root, ".git/filter-paused"))]);
    await expect(save()).rejects.toMatchObject({ code: "busy" });

    await expect(
      agent.dispatch("files.rename", { workspaceId, source, newName: "notes" }, signal),
    ).rejects.toMatchObject({ code: "busy" });

    await expect(
      agent.dispatch("files.create", { workspaceId, path: "note", kind: "file" }, signal),
    ).rejects.toMatchObject({ code: "busy", details: { waitingFor: "git.discard" } });

    const worktree = await listFileSource(agent, parent.id, basename(root));

    await expect(
      agent.dispatch(
        "files.rename",
        { workspaceId: parent.id, source: worktree, newName: "archive" },
        signal,
      ),
    ).rejects.toMatchObject({ code: "busy" });
  } finally {
    await writeFile(join(data, "resume"), "");
    await restoring;
  }

  expect(await readFile(join(root, "draft/minutes"))).toEqual(update);
  expect(await readFile(join(root, "file.txt"), "utf8")).toBe("original\n");
  await save();
  expect(await readFile(join(root, "file.txt"))).toEqual(update);
});

test.each(["finish", "cancel"])(
  "switching branches protects only the active worktree until the switch ends (%s)",
  async (outcome) => {
    const { data, root, cli, agent, signal, params } = await setup();
    const { workspaceId } = params;
    const siblingPath = `${root}-sibling`;

    await cli("worktree", "add", "--detach", siblingPath, "HEAD");
    const sibling = await agent.metadata.add(siblingPath);
    const parent = await agent.metadata.add(data);

    await cli("switch", "-c", "topic");
    await writeFile(join(root, "agenda"), "Meeting agenda\n");
    await writeFile(join(root, "file.txt"), "Topic notes\n");
    await cli("add", "agenda", "file.txt");
    await cli("commit", "-m", "Prepare meeting");
    const refOid = (await cli("rev-parse", "HEAD")).trim();

    await cli("switch", "main");
    await writeFile(join(root, ".gitattributes"), "agenda filter=pause\n");
    await cli("config", "filter.pause.smudge", pauseFilter);
    const update = Buffer.from("Wednesday confirmed\n");
    const save = (): Promise<SavedFile> => saveText(agent, workspaceId, "file.txt", update, signal);
    const controller = new AbortController();

    const switching = agent.dispatch(
      "git.branch.switch",
      { ...params, name: "topic", refOid },
      controller.signal,
    );

    try {
      await Promise.race([switching, waitForGitMarker(join(root, ".git/filter-paused"))]);
      await expect(save()).rejects.toMatchObject({ code: "busy" });

      await expect(
        agent.dispatch("files.create", { workspaceId, path: "note", kind: "file" }, signal),
      ).rejects.toMatchObject({ code: "busy" });

      const source = await listFileSource(agent, parent.id, basename(root));

      await expect(
        agent.dispatch(
          "files.rename",
          { workspaceId: parent.id, source, newName: "archive" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "busy" });

      await saveText(agent, sibling.id, "file.txt", update, signal);
      expect(await readFile(join(siblingPath, "file.txt"))).toEqual(update);
      if (outcome === "cancel") {
        controller.abort(new AppError("cancelled", "Cancel branch switch"));
      }
    } finally {
      await writeFile(join(data, "resume"), "");
      if (controller.signal.aborted) {
        await expect(switching).rejects.toMatchObject({ code: "cancelled" });
      } else {
        await switching;
        expect(await readFile(join(root, "file.txt"), "utf8")).toBe("Topic notes\n");
      }
    }

    // Terminating Git can leave the test repository locked after the switch has stopped.
    const indexLock: string = join(root, ".git/index.lock");

    if (outcome === "cancel" && existsSync(indexLock)) {
      await expect(save()).rejects.toMatchObject({ code: "index_locked" });
      await rm(indexLock);
    }

    await save();
    expect(await readFile(join(root, "file.txt"))).toEqual(update);
  },
);

test("operation replies preserve diagnostics, uncertainty and observed Git progress", () => {
  const reason: KitelineError = {
    code: "permission_denied",
    message: "Cannot save run",
    details: { path: "state" },
  };

  const error = OperationError.from(reason, "unknown", { stdout: "done", changedPaths: ["old"] });

  expect(errorReply("request", error)).toEqual({
    id: "request",
    outcome: "unknown",
    error: reason,
    result: { stdout: "done", changedPaths: ["old"] },
  });

  for (const progressed of [false, true]) {
    expect(
      errorReply(
        "request",
        gitProgressError(error, { progressed, result: { changedPaths: ["new"] } }),
      ),
    ).toEqual({
      id: "request",
      outcome: progressed ? "partial" : "unknown",
      error: reason,
      result: { stdout: "done", changedPaths: ["new"] },
    });
  }
});

test("aborting a rebase protects unstaged edits outside the conflicts", async () => {
  const { root, cli, agent, signal, params } = await setup();
  const policy = join(root, "file.txt");
  const notes = join(root, "notes.txt");

  await writeFile(notes, "original notes\n");
  await cli("add", "notes.txt");
  await cli("commit", "-m", "Add notes");
  await cli("switch", "-c", "topic");
  await writeFile(policy, "topic policy\n");
  await cli("commit", "-am", "Topic policy");
  await cli("switch", "main");
  await writeFile(policy, "main policy\n");
  await cli("commit", "-am", "Main policy");
  await cli("switch", "topic");
  await expect(cli("rebase", "--merge", "main")).rejects.toThrow();

  const status = await agent.dispatch("git.status", params, signal);
  const request = { ...params, expectedOperation: status.operation };

  await writeFile(policy, "partial resolution\n");
  await writeFile(notes, "another editor's notes\n");

  await expect(agent.dispatch("git.abort", request, signal)).rejects.toMatchObject({
    code: "conflict",
    details: { blockedPaths: ["notes.txt"] },
  });

  expect(await readFile(notes, "utf8")).toBe("another editor's notes\n");
  expect(await readFile(policy, "utf8")).toBe("partial resolution\n");

  await cli("restore", "--worktree", "--", "notes.txt");
  await agent.dispatch("git.abort", request, signal);

  expect(await cli("branch", "--show-current")).toBe("topic\n");
  expect(await readFile(policy, "utf8")).toBe("topic policy\n");

  await writeFile(notes, "new work after the rebase\n");

  await expect(agent.dispatch("git.abort", request, signal)).rejects.toMatchObject({
    code: "conflict",
    details: { reason: "operation_changed" },
  });

  expect(await readFile(notes, "utf8")).toBe("new work after the rebase\n");
});

test("Git dispatch preserves index, discard review, error invalidation and device directories", async () => {
  const { data, root, cli, agent, signal, params } = await setup();
  const changed = vi.spyOn(agent.watches, "notifyWritten");

  await writeFile(join(root, "file.txt"), "edited\n");

  expect(await agent.dispatch("git.status", params, signal)).toMatchObject({
    stagedCount: 0,
    totalCount: 1,
  });

  await agent.dispatch(
    "git.stage",
    await indexRequest(agent, params, "stage", ["file.txt"]),
    signal,
  );

  expect(await cli("diff", "--cached", "--name-only")).toBe("file.txt\n");

  await agent.dispatch(
    "git.unstage",
    await indexRequest(agent, params, "unstage", ["file.txt"]),
    signal,
  );

  expect(await cli("diff", "--cached", "--name-only")).toBe("");

  const review = (await agent.dispatch(
    "git.review",
    { ...params, paths: ["file.txt"], scope: "worktree" },
    signal,
  )) as GitReview;

  await agent.dispatch(
    "git.discard",
    { ...params, paths: review.paths, scope: "worktree", reviewToken: review.reviewToken },
    signal,
  );

  expect(await readFile(join(root, "file.txt"), "utf8")).toBe("original\n");
  changed.mockClear();

  await expect(
    agent.dispatch("git.branch.create", { ...params, name: "topic" }, signal),
  ).rejects.toMatchObject({ code: "invalid_argument" });

  expect(changed).not.toHaveBeenCalled();
  const absolutePath = join(data, "outside-workspace");

  expect(await agent.dispatch("directories.mkdir", { absolutePath }, signal)).toEqual({
    path: absolutePath,
  });

  expect(await agent.dispatch("directories.list", { absolutePath }, signal)).toMatchObject({
    path: absolutePath,
    entries: { items: [] },
  });
});

test("unstaging rejects two spellings of one selected path before touching the index", async () => {
  const { root, cli, agent, signal, params } = await setup();
  const path = join(root, "file.txt");

  await writeFile(path, "limit 50\n");
  await cli("add", "file.txt");
  const earlier = await indexRequest(agent, params, "unstage", ["file.txt"]);

  await writeFile(path, "limit 100\n");
  await cli("add", "file.txt");
  const current = await indexRequest(agent, params, "unstage", ["file.txt"]);

  const expectedChanges = {
    "./file.txt": earlier.expectedChanges["file.txt"],
    ...current.expectedChanges,
  };

  await expect(
    agent.dispatch("git.unstage", { ...params, expectedChanges }, signal),
  ).rejects.toMatchObject({
    code: "invalid_argument",
  });

  expect(await cli("show", ":file.txt")).toBe("limit 100\n");
});

test("a nested repository reported with a trailing slash remains a staging conflict", async () => {
  const { root, agent, params, signal, cli } = await setup();
  const nested = join(root, "nested");

  await mkdir(nested);
  const childGit = await gitRepoFixture(nested);

  await childGit("commit", "--allow-empty", "-m", "nested");
  const request = await indexRequest(agent, params, "stage", ["nested/"]);

  await expect(agent.dispatch("git.stage", request, signal)).rejects.toMatchObject({
    code: "conflict",
  });

  expect(await cli("diff", "--cached", "--name-only")).toBe("");
});

test.each(["stage", "unstage"] as const)(
  "%s rejects the entire queued selection when another writer replaces one staged version",
  async (action) => {
    const { root, cli, agent, signal, params } = await setup();
    const policy = join(root, "file.txt");
    const terms = join(root, "conditions.txt");

    await writeFile(policy, "limit 50\n");
    await writeFile(terms, "terms for 50\n");
    await cli("add", ".");
    await writeFile(policy, "limit 50\ntranslation pending\n");
    await rm(terms);

    const request = await indexRequest(agent, params, action, ["conditions.txt", "file.txt"]);
    let queued!: () => void;

    const pending = new Promise<void>((resolve) => {
      queued = resolve;
    });

    const writer = agent.gitWrites.run(
      { ...params, method: "git.stage", scope: "worktree", admission: signal },
      async () => {
        await pending;
        await writeFile(policy, "limit 100\n");
        await cli("add", "file.txt");
        await writeFile(policy, "limit 50\ntranslation pending\n");
      },
    );

    const operation = agent.dispatch(`git.${action}`, request, signal, ({ phase }) => {
      if (phase === "queued") {
        queued();
      }
    });

    await expect(operation).rejects.toMatchObject({ code: "conflict" });
    await writer;
    expect(await cli("show", ":file.txt")).toBe("limit 100\n");
    expect(await cli("show", ":conditions.txt")).toBe("terms for 50\n");
    expect(await readFile(policy, "utf8")).toBe("limit 50\ntranslation pending\n");
    await expect(readFile(terms)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

test("Git dispatch cancels a queued write and the shared queue accepts the next write", async () => {
  const { root, cli, agent, signal, params } = await setup();
  const changed = vi.spyOn(agent.watches, "notifyWritten");

  await writeFile(join(root, "file.txt"), "edited\n");
  const request = await indexRequest(agent, params, "stage", ["file.txt"]);
  let release!: () => void;
  let entered!: () => void;

  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  const first = agent.gitWrites.run(
    { ...params, method: "git.stage", scope: "worktree", admission: signal },
    async () => {
      entered();
      await held;
    },
  );

  await started;
  const controller = new AbortController();
  const progress: string[] = [];

  try {
    const queued = agent.dispatch("git.stage", request, controller.signal, (value) =>
      progress.push(value.phase),
    );

    const rejected = expect(queued).rejects.toMatchObject({ code: "cancelled" });

    await expect.poll(() => progress).toEqual(["queued"]);
    expect(changed).not.toHaveBeenCalled();
    controller.abort(new AppError("cancelled", "Cancelled by caller"));
    await rejected;
    expect(changed).toHaveBeenCalledExactlyOnceWith(params.workspaceId);
    expect(progress).toEqual(["queued"]);
    expect(await cli("diff", "--cached", "--name-only")).toBe("");
  } finally {
    release();
    await first;
  }

  await agent.dispatch("git.stage", request, signal);
  expect(await cli("diff", "--cached", "--name-only")).toBe("file.txt\n");
});

test.each([
  { method: "git.continue", input: { expectedOperation: null } },
  { method: "git.abort", input: { expectedOperation: [] } },
  { method: "git.branch.create", input: { switch: "yes", name: "topic" } },
  {
    method: "git.continue",
    input: { expectedOperation: { kind: 42, token: "token" } },
  },
  {
    method: "git.abort",
    input: { expectedOperation: { kind: "merge", token: 42 } },
  },
  { method: "git.branch.create", input: { switch: false, name: 42 } },
  { method: "git.commit", input: { message: " \n", indexToken: "token" } },
  { method: "git.stage", input: { expectedChanges: { "../outside": "token" } } },
  { method: "git.stage", input: { paths: ["file.txt"] } },
  { method: "git.unstage", input: { expectedChanges: { "file.txt": null } } },
  { method: "git.discard", input: { paths: ["file.txt"], scope: "invalid", reviewToken: "token" } },
  { method: "git.pull", input: { expectedHead: { oid: null } } },
] as const)(
  "$method rejects invalid parameters before waiting for the write gate",
  async ({ method, input }) => {
    const { agent, params, signal, cli } = await setup();
    const changed = vi.spyOn(agent.watches, "notifyWritten");
    const before = await cli("ls-files", "--stage", "-z");
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));

    const held = agent.gitWrites.run(
      { ...params, method: "git.stage", scope: "worktree", admission: signal },
      async () => {
        entered();
        await gate;
      },
    );

    await started;
    const progress: string[] = [];
    let settled = false;

    const pending = agent
      .dispatch(method, { ...params, ...input }, signal, (value) => progress.push(value.phase))
      .then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      )
      .then((result) => {
        settled = true;

        return result;
      });

    try {
      await expect.poll(() => settled).toBe(true);
      expect(progress).toEqual([]);
      expect(changed).not.toHaveBeenCalled();
    } finally {
      release();
      await held;
      await pending;
    }

    expect(await pending).toMatchObject({ error: { code: "invalid_argument" } });
    expect(progress).toEqual([]);
    expect(await cli("ls-files", "--stage", "-z")).toBe(before);
  },
);

test("branch JS parameters precede Git startup and startup failures stay outside the queue", async () => {
  const { data, agent, params, signal } = await setup();
  const changed = vi.spyOn(agent.watches, "notifyWritten");
  const progress: string[] = [];
  const branch = { ...params, name: "topic", switch: false };

  vi.stubEnv("PATH", join(data, "no-git"));
  for (const input of [{ workspaceId: 42 }, { repoId: 42 }, { startOid: "HEAD" }]) {
    await expect(
      agent.dispatch("git.branch.create", { ...branch, ...input }, signal, (value) =>
        progress.push(value.phase),
      ),
    ).rejects.toMatchObject({ code: "invalid_argument" });
  }

  await expect(
    agent.dispatch("git.branch.switch", { ...branch, refOid: 42 }, signal),
  ).rejects.toMatchObject({ code: "invalid_argument" });

  const failed = await agent
    .dispatch("git.branch.create", branch, signal, (value) => progress.push(value.phase))
    .catch((error: unknown) => errorReply("startup", error));

  expect(failed).toMatchObject({
    outcome: "failed",
    error: {
      code: "not_found",
    },
  });

  expect(progress).toEqual([]);
  expect(changed).not.toHaveBeenCalled();

  await expect(
    agent.dispatch(
      "git.stage",
      { ...params, expectedChanges: { "file.txt": "token" } },
      signal,
      (value) => progress.push(value.phase),
    ),
  ).rejects.toMatchObject({
    code: "not_found",
    message: expect.stringContaining("Repository is unavailable"),
  });

  expect(progress).toEqual(["queued"]);
  expect(changed).toHaveBeenCalledExactlyOnceWith(params.workspaceId);
});

test("branch grammar precedes repository lookup while valid names retain queue state checks", async () => {
  const { root, cli, agent, params, signal } = await setup();
  const changed = vi.spyOn(agent.watches, "notifyWritten");
  const oid = (await cli("rev-parse", "HEAD")).trim();
  const progress: string[] = [];
  const report = (value: { phase: string }) => progress.push(value.phase);

  for (const method of ["git.branch.create", "git.branch.switch", "git.branch.delete"]) {
    await expect(
      agent.dispatch(
        method,
        {
          workspaceId: "missing",
          repoId: "missing",
          name: "bad..name",
          switch: false,
          refOid: oid,
        },
        signal,
        report,
      ),
    ).rejects.toMatchObject({ code: "invalid_argument" });
  }

  expect(progress).toEqual([]);
  expect(changed).not.toHaveBeenCalled();

  const branch = { ...params, name: "topic", switch: false, startOid: oid };

  await expect(
    agent.dispatch("git.branch.create", { ...branch, repoId: "missing" }, signal, report),
  ).rejects.toMatchObject({ code: "not_found" });

  expect(progress).toEqual([]);
  expect(changed).toHaveBeenCalledExactlyOnceWith(params.workspaceId);
  changed.mockClear();

  await expect(
    agent.dispatch("git.branch.create", { ...branch, workspaceId: "missing" }, signal, report),
  ).rejects.toMatchObject({ code: "not_found" });

  expect(progress).toEqual(["queued"]);
  expect(changed).toHaveBeenCalledExactlyOnceWith("missing");
  changed.mockClear();
  progress.length = 0;

  await rename(root, root + ".moved");
  try {
    await expect(agent.dispatch("git.branch.create", branch, signal, report)).rejects.toMatchObject(
      {
        code: "not_found",
      },
    );

    expect(progress).toEqual(["queued"]);
    expect(changed).toHaveBeenCalledExactlyOnceWith(params.workspaceId);
  } finally {
    await rename(root + ".moved", root);
  }

  changed.mockClear();
  progress.length = 0;

  await agent.dispatch("git.branch.create", branch, signal, report);
  expect(progress).toEqual(["queued", "running"]);
  await agent.dispatch("git.branch.switch", { ...params, name: "topic", refOid: oid }, signal);
  expect(await cli("branch", "--show-current")).toBe("topic\n");
  await agent.dispatch("git.branch.switch", { ...params, name: "main", refOid: oid }, signal);
  await agent.dispatch("git.branch.delete", { ...params, name: "topic", refOid: oid }, signal);
  expect(await cli("branch", "--list", "topic")).toBe("");
});

const plannedMerge = { expectedOperation: { kind: "merge", token: "reviewed-merge" } };
const topicBranch = { name: "topic", refOid: "a".repeat(40) };
const currentHead = { expectedHead: { symbolicRef: "refs/heads/main", oid: topicBranch.refOid } };
const selectedFile = { expectedChanges: { "file.txt": "reviewed-version" } };

test.each([
  { method: "git.pull", input: currentHead, protects: "worktree" },
  { method: "git.branch.switch", input: topicBranch, protects: "worktree" },
  { method: "git.branch.create", input: { name: "topic", switch: true }, protects: "worktree" },
  { method: "git.continue", input: plannedMerge, protects: "worktree" },
  { method: "git.abort", input: plannedMerge, protects: "worktree" },
  { method: "git.stage", input: selectedFile, protects: "worktree" },
  {
    method: "git.discard",
    input: { paths: ["file.txt"], scope: "all", reviewToken: "reviewed-discard" },
    protects: "worktree",
  },
  { method: "git.unstage", input: selectedFile, protects: "entry" },
  {
    method: "git.commit",
    input: { message: "Update file", indexToken: "reviewed-index" },
    protects: "entry",
  },
  { method: "git.branch.create", input: { name: "topic", switch: false }, protects: "entry" },
  { method: "git.branch.delete", input: topicBranch, protects: "entry" },
  { method: "git.fetch", input: {}, protects: "entry" },
  { method: "git.push", input: currentHead, protects: "entry" },
] as const)(
  "$method protects the $protects before repository verification",
  async ({ method, input, protects }): Promise<void> => {
    const { agent, data, root, params, signal } = await setup();
    const outer = await agent.metadata.add(data);
    const source = await listFileSource(agent, outer.id, basename(root));
    const cancellation: string = "Stop before running the Git command";

    vi.spyOn(Repositories.prototype, "verifyAndRemember").mockImplementationOnce(async () => {
      const busy = { code: "busy", details: { waitingFor: method } };

      await expect(
        agent.dispatch("files.rename", { workspaceId: outer.id, source, newName: "moved" }, signal),
      ).rejects.toMatchObject(busy);

      const create = agent.dispatch(
        "files.create",
        { workspaceId: params.workspaceId, path: "draft", kind: "file" },
        signal,
      );

      if (protects === "worktree") {
        await expect(create).rejects.toMatchObject(busy);
      } else {
        await expect(create).resolves.toMatchObject({ kind: "file", path: "draft" });
      }

      throw new AppError("cancelled", cancellation);
    });

    await expect(agent.dispatch(method, { ...params, ...input }, signal)).rejects.toThrow(
      cancellation,
    );
  },
);

test.each([{ switchTo: true }, { switchTo: false }])(
  "branch creation switches only when requested (switch: $switchTo)",
  async ({ switchTo }): Promise<void> => {
    const { agent, cli, params, signal } = await setup();

    await agent.dispatch(
      "git.branch.create",
      { ...params, name: "review", switch: switchTo },
      signal,
    );

    expect((await cli("branch", "--show-current")).trim()).toBe(switchTo ? "review" : "main");
  },
);

test("branch creation and direct switching keep ignored files until moved aside", async () => {
  const { agent, params, signal, root, cli } = await setup();
  const startOid = (await cli("rev-parse", "HEAD")).trim();
  const file = join(root, "file.txt");
  const savedName = "saved.txt";

  await cli("rm", "--cached", "file.txt");
  await writeFile(join(root, ".gitignore"), "file.txt\n");
  await cli("add", ".gitignore");
  await cli("commit", "-m", "Keep local settings out of version control");
  await writeFile(file, "personal settings\n");
  expect(await cli("status", "--porcelain")).toBe("");

  const branch = { ...params, name: "defaults" };

  await expect(
    agent.dispatch("git.branch.create", { ...branch, startOid, switch: true }, signal),
  ).rejects.toMatchObject({
    outcome: "partial",
    result: { created: true, switched: false },
  });

  expect((await cli("rev-parse", "refs/heads/defaults")).trim()).toBe(startOid);
  expect(await readFile(file, "utf8")).toBe("personal settings\n");

  const switchToDefaults = (): Promise<RpcResult<"git.branch.switch">> =>
    agent.dispatch("git.branch.switch", { ...branch, refOid: startOid }, signal);

  await expect(switchToDefaults()).rejects.toMatchObject({ outcome: "unknown" });
  expect(await cli("branch", "--show-current")).toBe("main\n");
  expect(await cli("status", "--porcelain")).toBe("");
  expect(await readFile(file, "utf8")).toBe("personal settings\n");

  const { workspaceId } = params;
  const source = await listFileSource(agent, workspaceId, "file.txt");

  await agent.dispatch("files.rename", { workspaceId, source, newName: savedName }, signal);
  await switchToDefaults();
  expect(await cli("branch", "--show-current")).toBe("defaults\n");
  expect(await readFile(file, "utf8")).toBe("original\n");
  expect(await readFile(join(root, savedName), "utf8")).toBe("personal settings\n");
});

type ControlGitFixture = Omit<Awaited<ReturnType<typeof setup>>, "data"> & {
  peer: WebSocket;
  replies: Map<string, unknown>;
  progress: Map<string, string[]>;
};

async function startControlGitFixture(
  options: { limits?: Partial<AgentConfig["limits"]> } = {},
): Promise<ControlGitFixture> {
  const server = createServer();
  const sockets = new WebSocketServer({ server });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  cleanups.push(async () => {
    for (const socket of sockets.clients) {
      socket.terminate();
    }

    await new Promise<void>((resolve) => sockets.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const address = server.address();

  if (address === null || typeof address === "string") {
    throw new Error("Expected TCP address");
  }

  const { agent, params, signal, root, cli } = await setup({
    server: `http://127.0.0.1:${address.port}`,
    limits: options.limits,
  });

  await writeFile(join(root, "completed.txt"), "within the Git deadline\n");
  await writeFile(join(root, "expired.txt"), "must not be staged\n");
  const connected = new Promise<WebSocket>((resolve) => sockets.once("connection", resolve));

  await agent.start();
  const peer = await connected;
  const replies = new Map<string, unknown>();
  const progress = new Map<string, string[]>();

  peer.on("message", (raw) => {
    const message = record(JSON.parse(raw.toString()));

    if (message.type === "rpc.result") {
      const reply = record(message.reply);

      replies.set(string(reply.id), reply);
    }

    if (message.type === "request.progress") {
      const id = string(message.id);
      const phases = progress.get(id) ?? [];

      phases.push(string(message.phase));
      progress.set(id, phases);
    }
  });

  peer.send(JSON.stringify({ type: "welcome", connectionId: "test", serverVersion: appVersion }));

  return { agent, params, signal, root, cli, peer, replies, progress };
}

test("removing a workspace releases only its own scans and registrations without a watch update", async (): Promise<void> => {
  const { agent, params, data, root, signal }: Awaited<ReturnType<typeof setup>> = await setup();
  const outer: Workspace = await agent.metadata.add(data);
  const parentWorkspace: RpcParams<"workspaces.remove"> = { workspaceId: outer.id };

  await expect(agent.dispatch("repos.discover", parentWorkspace, signal)).resolves.toMatchObject({
    repos: [{ id: params.repoId, path: "workspace" }],
  });

  await agent.dispatch("workspaces.remove", parentWorkspace, signal);

  await expect(agent.dispatch("git.status", params, signal)).resolves.toMatchObject({
    branch: "main",
  });

  const saved: typeof agentLimits = { ...agentLimits };

  try {
    Object.assign(agentLimits, { discoveryDirectories: 1, cursorsPerDevice: 1 });
    const workspaceId: string = params.workspaceId;
    const partial: RepoDiscovery = await agent.dispatch("repos.discover", { workspaceId }, signal);

    expect(partial.scanCursor).toBeTruthy();
    await agent.dispatch("workspaces.remove", { workspaceId }, signal);
    const added: Workspace = await agent.dispatch("workspaces.add", { absolutePath: root }, signal);

    await expect(
      agent.dispatch("git.status", { workspaceId: added.id, repoId: params.repoId }, signal),
    ).rejects.toMatchObject({ code: "not_found" });

    await expect(
      agent.dispatch("repos.discover", { workspaceId: added.id }, signal),
    ).resolves.toMatchObject({ repos: [{ id: params.repoId }] });
  } finally {
    Object.assign(agentLimits, saved);
  }
});

test("changing watches during discovery preserves the scan and the repository on return", async (): Promise<void> => {
  const { agent, params, root, peer, replies } = await startControlGitFixture();

  expect(agent.config.limits.rpcTimeout).toBe(defaultAgentLimits.rpcTimeout);
  const otherRoot = join(root, "other-workspace");

  await mkdir(otherRoot);
  const otherWorkspace = await agent.metadata.add(otherRoot);

  const sendRequest = async (
    id: string,
    method: string,
    requestParams: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    peer.send(JSON.stringify({ type: "rpc.request", id, method, params: requestParams }));
    await expect.poll(() => replies.has(id)).toBe(true);

    return record(replies.get(id));
  };

  const pending: ReturnType<typeof sendRequest> = sendRequest(
    "initial-discovery",
    "repos.discover",
    {
      workspaceId: params.workspaceId,
    },
  );

  const otherFolder: RpcParams<"files.list"> = { workspaceId: otherWorkspace.id, path: "." };

  peer.send(JSON.stringify({ type: "watch.set", targets: [otherFolder] }));

  await expect(pending).resolves.toMatchObject({
    outcome: "succeeded",
    result: { complete: true, repos: [{ id: params.repoId }] },
  });

  peer.send(JSON.stringify({ type: "watch.set", targets: [params] }));
  const before = await sendRequest("initial-status", "git.status", params);

  expect(before, JSON.stringify(before)).toMatchObject({
    outcome: "succeeded",
    result: { branch: "main" },
  });

  peer.send(JSON.stringify({ type: "watch.set", targets: [] }));

  await expect(
    sendRequest("other-workspace-files", "files.list", otherFolder),
  ).resolves.toMatchObject({
    outcome: "succeeded",
  });

  peer.send(JSON.stringify({ type: "watch.set", targets: [params] }));
  const returned = await sendRequest("returned-status", "git.status", params);

  expect(returned, JSON.stringify(returned)).toEqual({ ...before, id: "returned-status" });

  expect([...replies.keys()]).toEqual([
    "initial-discovery",
    "initial-status",
    "other-workspace-files",
    "returned-status",
  ]);

  const control = agent.socket;

  if (!control) {
    throw new Error("Expected an agent control connection");
  }

  const disconnected = once(control, "close");

  peer.close();
  await disconnected;

  await expect(
    agent.dispatch("git.status", params, new AbortController().signal),
  ).rejects.toMatchObject({
    code: "not_found",
    message: "Repository was not found or has expired; refresh repositories",
  });
});

test("control Git deadlines cover queued writes on every platform", async () => {
  // Observe the actual response even if the queued write uses its full deadline.
  const replyTimeoutMs: number = 3_000;

  const { agent, params, signal, cli, peer, replies, progress } = await startControlGitFixture({
    limits: { rpcTimeout: 50, gitWriteTimeout: 1500 },
  });

  for (const id of ["completed", "expired"]) {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));

    const held = agent.gitWrites.run(
      { ...params, method: "git.stage", scope: "worktree", admission: signal },
      async () => {
        entered();
        await gate;
      },
    );

    await started;
    try {
      peer.send(
        JSON.stringify({
          type: "rpc.request",
          id,
          method: "git.stage",
          params: await indexRequest(agent, params, "stage", [`${id}.txt`]),
        }),
      );

      await expect.poll(() => progress.get(id)).toEqual(["queued"]);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(replies.has(id)).toBe(false);

      if (id === "completed") {
        release();
        await held;
      }

      await expect.poll(() => replies.has(id), { timeout: replyTimeoutMs }).toBe(true);

      if (id === "completed") {
        expect(replies.get(id)).toMatchObject({
          outcome: "succeeded",
          result: {
            changedPaths: ["completed.txt"],
          },
        });

        expect(progress.get(id)?.at(-1)).toBe("running");
      } else {
        expect(replies.get(id)).toMatchObject({
          outcome: "failed",
          error: { code: "timeout" },
        });

        expect(progress.get(id)).toEqual(["queued"]);
      }
    } finally {
      release();
      await held;
    }
  }

  expect(await cli("diff", "--cached", "--name-only")).toBe("completed.txt\n");
  expect(await cli("show", ":completed.txt")).toBe("within the Git deadline\n");
}, 15000);

// Windows: this test observes a delayed check-ref-format POSIX wrapper.
test.skipIf(process.platform === "win32")(
  "control Git deadlines include branch-name validation before queueing",
  async () => {
    const { agent, params, cli, peer, replies, progress } = await startControlGitFixture({
      limits: { rpcTimeout: 50, gitWriteTimeout: 1500 },
    });

    const actualGit = (await exec("/bin/sh", ["-c", "command -v git"])).stdout.trim();
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    const bin = join(agent.config.dataDir, "git-bin");
    const ready = join(bin, "grammar-ready");

    await mkdir(bin);

    await writeFile(
      join(bin, "git"),
      `#!/bin/sh
case " $* " in
  *" check-ref-format "*)
    echo ready > ${quote(ready)}
    exec sleep 30
    ;;
esac
exec ${quote(actualGit)} "$@"
`,
    );

    await chmod(join(bin, "git"), 0o755);
    vi.stubEnv("PATH", bin + ":" + process.env.PATH);
    const changed = vi.spyOn(agent.watches, "notifyWritten");
    const id = "grammar-timeout";

    peer.send(
      JSON.stringify({
        type: "rpc.request",
        id,
        method: "git.branch.create",
        params: { ...params, name: id, switch: false },
      }),
    );

    await expect.poll(() => readFile(ready, "utf8")).toBe("ready\n");
    expect(replies.has(id)).toBe(false);
    expect(progress.has(id)).toBe(false);

    await expect
      .poll(() => replies.get(id), { timeout: 4000 })
      .toMatchObject({ outcome: "failed", error: { code: "timeout" } });

    expect(progress.has(id)).toBe(false);
    expect(changed).not.toHaveBeenCalled();
    expect(await cli("branch", "--list", "grammar-*")).toBe("");
  },
  15000,
);

test("comparison RPCs keep origin HEAD usable with a non-UTF-8 remote name", async (): Promise<void> => {
  const { agent, cli, data, root, params, signal } = await setup();
  const remoteConfig: string = join(data, "legacy.gitconfig");
  const baseRef: string = "refs/remotes/origin/trunk";

  await writeFile(remoteConfig, '[remote "café"]\n  url = .\n', "latin1");
  await cli("config", "include.path", remoteConfig);
  await cli("remote", "add", "origin", ".");
  await cli("update-ref", baseRef, "HEAD");
  await cli("update-ref", "refs/remotes/origin/main", "HEAD");
  await cli("symbolic-ref", "refs/remotes/origin/HEAD", baseRef);
  await writeFile(join(root, "file.txt"), "updated\n");

  const comparison = await agent.dispatch("git.compare", params, signal);
  const baseOid = (await cli("rev-parse", "HEAD")).trim();

  expect(comparison).toMatchObject({ defaultBaseRef: baseRef, baseRef, baseOid });

  await expect(
    agent.dispatch("git.diffFiles", { ...params, side: "compare", baseOid }, signal),
  ).resolves.toMatchObject({ files: [{ path: "file.txt", status: "M" }] });

  await cli("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");

  await expect(agent.dispatch("git.compare", params, signal)).rejects.toMatchObject({
    code: "unsupported",
  });

  await expect(
    agent.dispatch(
      "git.diff",
      { ...params, baseOid, side: "compare", path: "file.txt", status: "M" },
      signal,
    ),
  ).resolves.toMatchObject({ patch: expect.stringContaining("+updated") });
});

// This clone needs a source branch longer than the macOS and default Windows path limits.
test.skipIf(process.platform !== "linux")(
  "comparison RPCs round-trip a packed tracking ref at the limit and omit longer ones",
  async (): Promise<void> => {
    const { agent, cli, data, root, signal } = await setup();
    const clone: string = join(data, "clone");
    const refLimit: number = 4096;
    const segment: string = "integration-review/";
    const looseBranchBudget: number = 2 * 1024;
    const remoteDepth: number = Math.ceil((refLimit - looseBranchBudget) / segment.length);
    const remote: string = segment.repeat(remoteDepth) + "upstream";
    const prefix: string = `refs/remotes/${remote}/`;
    const branchLength: number = refLimit - prefix.length;
    const directories: string = segment.repeat(Math.floor((branchLength - 1) / segment.length));
    const branch: string = directories.padEnd(branchLength, "x");
    const longerBranch: string = branch + "y";
    const baseRef: string = prefix + branch;
    const defaultBaseRef: string = prefix + "main";
    const original: string = (await cli("rev-parse", "HEAD")).trim();

    await cli("branch", branch);
    await cli("branch", longerBranch);
    // Leave the source HEAD unborn so clone need not write a loose HEAD under the long remote.
    await cli("symbolic-ref", "HEAD", "refs/heads/unborn");
    await cli("clone", "--no-local", "--origin", remote, root, clone);
    await cli("-C", clone, "checkout", "-b", "working", original);
    await writeFile(join(clone, "file.txt"), "updated\n");
    const workspaceId: string = (await agent.metadata.add(clone)).id;
    const { repos } = record(await agent.dispatch("repos.discover", { workspaceId }, signal));

    assert(Array.isArray(repos));
    const [repository]: unknown[] = repos;
    const repoId: string = string(record(repository).id);
    const params: { workspaceId: string; repoId: string } = { workspaceId, repoId };

    await expect(agent.dispatch("git.compare", params, signal)).resolves.toMatchObject({
      baseRef: defaultBaseRef,
    });

    await expect(
      agent.dispatch("git.compare", { ...params, base: { ref: baseRef } }, signal),
    ).resolves.toMatchObject({
      baseRef,
      defaultBaseRef,
      basesTruncated: true,
      bases: [
        { ref: defaultBaseRef, name: `${remote}/main` },
        { ref: baseRef, name: `${remote}/${branch}` },
        { ref: "refs/heads/working", name: "working" },
      ],
      baseOid: original,
    });

    await expect(
      agent.dispatch(
        "git.diff",
        { ...params, baseOid: original, side: "compare", path: "file.txt", status: "M" },
        signal,
      ),
    ).resolves.toMatchObject({ patch: expect.stringContaining("+updated") });

    const oversized: string = prefix + longerBranch;

    await expect(
      agent.dispatch("git.compare", { ...params, base: { ref: oversized } }, signal),
    ).rejects.toMatchObject({ code: "invalid_argument" });

    await expect(
      agent.dispatch("git.compare", { ...params, tip: { ref: oversized } }, signal),
    ).rejects.toMatchObject({ code: "invalid_argument" });
  },
);

test("comparison RPCs expose branch bases, distinct untracked diffs and argument errors", async () => {
  const { agent, root, cli, params, signal } = await setup();

  await cli("switch", "-c", "feature");
  await cli("rm", "--cached", "file.txt");
  await writeFile(join(root, "file.txt"), "replacement\n");
  const comparison = await agent.dispatch("git.compare", params, signal);

  expect(comparison.baseRef).toBe("refs/heads/main");
  assert(comparison.mergeBaseOid);
  const source = { ...params, side: "compare", baseOid: comparison.mergeBaseOid } as const;

  expect(await agent.dispatch("git.diffFiles", source, signal)).toMatchObject({
    files: [
      { path: "file.txt", status: "D" },
      { path: "file.txt", status: "?" },
    ],
  });

  const deleted = await agent.dispatch(
    "git.diff",
    { ...source, path: "file.txt", status: "D" },
    signal,
  );

  expect(deleted).toMatchObject({ summary: { status: "D" } });

  const replacement = await agent.dispatch(
    "git.diff",
    { ...source, path: "file.txt", status: "?" },
    signal,
  );

  expect(replacement).toMatchObject({ summary: { status: "?" } });
  for (const invalid of [
    { method: "git.diffFiles", args: { ...source, offset: -1 } },
    { method: "git.compare", args: { base: { ref: "HEAD~1" } } },
    { method: "git.compare", args: { tip: { oid: "HEAD" } } },
    { method: "git.compare", args: { tip: { ref: "refs/heads/main", oid: source.baseOid } } },
    {
      method: "git.diff",
      args: { side: "compare", baseOid: "HEAD~1", path: "file.txt", status: "M" },
    },
  ]) {
    await expect(
      agent.dispatch(invalid.method, { ...params, ...invalid.args }, signal),
    ).rejects.toMatchObject({ code: "invalid_argument" });
  }
});

test("commit message dispatch reads the selected OID within its registered workspace", async () => {
  const { agent, cli, params, signal } = await setup();
  const commitOid = (await cli("rev-parse", "HEAD")).trim();

  await cli("commit", "--allow-empty", "-m", "new HEAD");

  expect(await agent.dispatch("git.commitMessage", { ...params, commitOid }, signal)).toEqual({
    message: "base\n",
  });

  await expect(
    agent.dispatch("git.commitMessage", { ...params, commitOid: "HEAD" }, signal),
  ).rejects.toMatchObject({ code: "invalid_argument" });

  await expect(
    agent.dispatch("git.commitMessage", { ...params, repoId: "unknown", commitOid }, signal),
  ).rejects.toMatchObject({ code: "not_found" });

  const outside = await agent.metadata.add(await mkdtemp(join(tmpdir(), "kiteline-git-outside-")));

  cleanups.push(() => rm(outside.path, { recursive: true, force: true }));

  await expect(
    agent.dispatch("git.commitMessage", { ...params, workspaceId: outside.id, commitOid }, signal),
  ).rejects.toMatchObject({ code: "not_found" });
});

test("a cancelled Git hook reports unknown through dispatch, notifies once, and releases the next write", async () => {
  const { agent, params, signal, root, cli } = await setup();

  await writeFile(join(root, "file.txt"), "ready to commit\n");

  await agent.dispatch(
    "git.stage",
    await indexRequest(agent, params, "stage", ["file.txt"]),
    signal,
  );

  const before = (await agent.dispatch("git.status", params, signal)) as GitStatus;
  const hook = join(root, ".git/hooks/pre-commit");

  await writeFile(hook, "#!/bin/sh\necho ready > .git/hook-ready\nsleep 30\n");
  await chmod(hook, 0o755);
  const changed = vi.spyOn(agent.watches, "notifyWritten");
  const controller = new AbortController();

  const pending = agent.dispatch(
    "git.commit",
    { ...params, message: "cancelled commit", indexToken: before.indexToken },
    controller.signal,
  );

  const rejected = expect(pending).rejects.toMatchObject({
    code: "cancelled",
    outcome: "unknown",
  });

  try {
    await expect
      .poll(() => readFile(join(root, ".git/hook-ready"), "utf8"), gitScriptStartup)
      .toBe("ready\n");

    expect(changed).not.toHaveBeenCalled();
    controller.abort(new AppError("cancelled", "Cancel running Git"));
    await rejected;
    expect(changed).toHaveBeenCalledExactlyOnceWith(params.workspaceId);
    expect(await cli("log", "-1", "--format=%s")).toBe("base\n");

    await rm(hook);
    const current = (await agent.dispatch("git.status", params, signal)) as GitStatus;

    await agent.dispatch(
      "git.commit",
      { ...params, message: "after cancellation", indexToken: current.indexToken },
      signal,
    );

    expect(await cli("log", "-1", "--format=%s")).toBe("after cancellation\n");
    expect(await cli("show", "HEAD:file.txt")).toBe("ready to commit\n");
    expect(changed).toHaveBeenCalledTimes(2);
  } finally {
    controller.abort(new AppError("cancelled", "Finish test Git operation"));
    await Promise.allSettled([pending, rejected]);
  }
}, 10000);

test("accepted Git dispatch awaits the queued write and notifies before close releases repositories and watches", async () => {
  const { root, cli, agent, signal, params } = await setup();

  await writeFile(join(root, "file.txt"), "edited\n");
  const order: string[] = [];

  const changed = vi.spyOn(agent.watches, "notifyWritten").mockImplementation(() => {
    order.push("changed");
  });

  const originalRepoClose = Repositories.prototype.close;

  const repoClose = vi.spyOn(Repositories.prototype, "close").mockImplementation(async function (
    this: Repositories,
  ) {
    order.push("repos.close");
    await originalRepoClose.call(this);
  });

  const originalWatchClose = agent.watches.close.bind(agent.watches);

  const watchClose = vi.spyOn(agent.watches, "close").mockImplementation(async () => {
    order.push("watches.close");
    await originalWatchClose();
  });

  let entered!: () => void;
  let release!: () => void;

  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });

  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const held = agent.gitWrites.run(
    { ...params, method: "git.stage", scope: "worktree", admission: signal },
    async () => {
      entered();
      await gate;
    },
  );

  await started;
  let queued!: () => void;

  const enqueued = new Promise<void>((resolve) => {
    queued = resolve;
  });

  let completed = false;

  const pending = agent
    .dispatch(
      "git.stage",
      await indexRequest(agent, params, "stage", ["file.txt"]),
      signal,
      (value) => {
        if (value.phase === "queued") {
          queued();
        }
      },
    )
    .then((result) => {
      completed = true;

      return result;
    });

  let closing: Promise<void> | undefined;

  try {
    await enqueued;
    expect(completed).toBe(false);
    expect(changed).not.toHaveBeenCalled();
    expect(await cli("diff", "--cached", "--name-only")).toBe("");
    closing = agent.close();
    expect(repoClose).not.toHaveBeenCalled();
    expect(watchClose).not.toHaveBeenCalled();
    release();
    await held;

    expect(await pending).toEqual({ changedPaths: ["file.txt"] });

    await closing;
    expect(changed).toHaveBeenCalledExactlyOnceWith(params.workspaceId);
    expect(order[0]).toBe("changed");
    expect(order.slice(1).sort()).toEqual(["repos.close", "watches.close"]);
    expect(await cli("show", ":file.txt")).toBe("edited\n");
  } finally {
    release();
    await held;
    await pending;
    await closing;
  }
});

test("linked worktrees share the write gate and queued commits validate the current index token", async () => {
  const { root, cli, agent, signal, params } = await setup();
  const linked = join(root, "linked");

  await cli("worktree", "add", "-b", "linked", linked);

  const discovery = (await agent.dispatch(
    "repos.discover",
    { workspaceId: params.workspaceId },
    signal,
  )) as RepoDiscovery;

  const primary = discovery.repos.find((repo) => repo.id === params.repoId)!;
  const secondary = discovery.repos.find((repo) => repo.rootPath === linked)!;

  expect(secondary.id).not.toBe(primary.id);
  expect(secondary.commonDir).toBe(primary.commonDir);
  const linkedParams = { workspaceId: params.workspaceId, repoId: secondary.id };
  const changed = vi.spyOn(agent.watches, "notifyWritten");

  await writeFile(join(linked, "file.txt"), "linked edit\n");

  // Hold the primary worktree, then submit through the distinct linked repo ID.
  async function holdPrimary() {
    let entered!: () => void;
    let release!: () => void;

    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });

    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const held = agent.gitWrites.run(
      { ...params, method: "git.stage", scope: "worktree", admission: signal },
      async () => {
        entered();
        await gate;
      },
    );

    await started;

    return { release, held };
  }

  const first = await holdPrimary();
  const events: FileProgress[] = [];

  const stage = agent.dispatch(
    "git.stage",
    await indexRequest(agent, linkedParams, "stage", ["file.txt"]),
    signal,
    (value) => events.push(value),
  );

  try {
    await expect.poll(() => events.at(-1)).toEqual({ phase: "queued", waitingFor: "git.stage" });
    expect(changed).not.toHaveBeenCalled();
    expect(await cli("-C", linked, "diff", "--cached", "--name-only")).toBe("");
  } finally {
    first.release();
    await first.held;
    await stage;
  }

  expect(events.at(-1)).toEqual({ phase: "running" });
  expect(changed).toHaveBeenCalledExactlyOnceWith(params.workspaceId);
  expect(await cli("-C", linked, "show", ":file.txt")).toBe("linked edit\n");
  expect(await cli("diff", "--cached", "--name-only")).toBe("");
  const before = (await agent.dispatch("git.status", linkedParams, signal)) as GitStatus;
  const head = await cli("-C", linked, "rev-parse", "HEAD");
  const second = await holdPrimary();
  const commitPhases: string[] = [];

  const pending = agent.dispatch(
    "git.commit",
    { ...linkedParams, message: "stale", indexToken: before.indexToken },
    signal,
    (value) => commitPhases.push(value.phase),
  );

  const rejected = expect(pending).rejects.toMatchObject({
    code: "conflict",
    details: { reason: "commit_changed" },
  });

  try {
    await expect.poll(() => commitPhases).toEqual(["queued"]);
    await writeFile(join(linked, "file.txt"), "external index change\n");
    await cli("-C", linked, "add", "file.txt");
  } finally {
    second.release();
    await second.held;
    await rejected;
  }

  expect(await cli("-C", linked, "rev-parse", "HEAD")).toBe(head);
  expect(await cli("-C", linked, "show", ":file.txt")).toBe("external index change\n");
});

test("concurrent switches in linked worktrees put exactly one worktree on the requested branch", async () => {
  const { root, cli, agent, signal, params } = await setup();
  const linked = join(root, "linked");

  await cli("worktree", "add", "-b", "linked", linked);
  await cli("branch", "review");
  const refOid = (await cli("rev-parse", "HEAD")).trim();

  const discovery = await agent.dispatch(
    "repos.discover",
    { workspaceId: params.workspaceId },
    signal,
  );

  expect(discovery.repos).toHaveLength(2);

  const switches = discovery.repos.map(({ id }) =>
    agent.dispatch(
      "git.branch.switch",
      {
        workspaceId: params.workspaceId,
        repoId: id,
        name: "review",
        refOid,
      },
      signal,
    ),
  );

  const results = await Promise.allSettled(switches);

  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  const checkedOut = await cli("worktree", "list", "--porcelain");

  expect(checkedOut.match(/^branch refs\/heads\/review$/gm)).toHaveLength(1);
  for (const worktree of [root, linked]) {
    expect(await cli("-C", worktree, "diff", "--cached", "--name-only")).toBe("");
    expect(await readFile(join(worktree, "file.txt"), "utf8")).toBe("original\n");
  }
});

test("a rewritten branch stays pinned and direct comparisons show only the requested revisions", async (): Promise<void> => {
  const { agent, root, cli, params, signal } = await setup();
  const file: string = join(root, "file.txt");
  const ancestor: string = (await cli("rev-parse", "HEAD")).trim();

  await cli("switch", "-c", "topic");
  await writeFile(file, "reviewed\n");
  await cli("commit", "-am", "first review");
  const reviewed: string = (await cli("rev-parse", "HEAD")).trim();

  await cli("switch", "main");
  await writeFile(join(root, "upstream.txt"), "not in topic\n");
  await cli("add", ".");
  await cli("commit", "-m", "advance main");
  const upstream: string = (await cli("rev-parse", "HEAD")).trim();

  const selection = await agent.dispatch(
    "git.compare",
    {
      ...params,
      base: { ref: "refs/heads/main" },
      tip: { ref: "refs/heads/topic" },
    },
    signal,
  );

  expect(selection).toMatchObject({ baseOid: upstream, tipOid: reviewed, mergeBaseOid: ancestor });
  await cli("switch", "topic");
  await writeFile(file, "reworked\n");
  await cli("commit", "--amend", "-am", "rework");
  const rewritten: string = (await cli("rev-parse", "HEAD")).trim();

  await writeFile(file, "worktree\n");
  await writeFile(join(root, "untracked.txt"), "other\n");

  const fixed = {
    ...params,
    side: "compare",
    baseOid: selection.mergeBaseOid,
    tipOid: selection.tipOid,
  };

  const page = await agent.dispatch("git.diffFiles", fixed, signal);

  expect(page.files).toMatchObject([{ path: "file.txt", status: "M", additions: 1, deletions: 1 }]);

  const original = await agent.dispatch(
    "git.diff",
    { ...fixed, path: "file.txt", status: "M" },
    signal,
  );

  expect(original.patch).toContain("+reviewed");
  expect(original.patch).not.toContain("reworked");
  const direct = { ...fixed, baseOid: selection.baseOid };

  expect((await agent.dispatch("git.diffFiles", direct, signal)).files).toMatchObject([
    { path: "file.txt", status: "M" },
    { path: "upstream.txt", status: "D" },
  ]);

  const rework = await agent.dispatch(
    "git.compare",
    {
      ...params,
      base: { oid: reviewed },
      tip: { oid: rewritten },
    },
    signal,
  );

  expect(rework).toMatchObject({ baseOid: reviewed, tipOid: rewritten, mergeBaseOid: ancestor });

  const diff = await agent.dispatch(
    "git.diff",
    {
      ...fixed,
      baseOid: rework.baseOid,
      tipOid: rework.tipOid,
      path: "file.txt",
      status: "M",
    },
    signal,
  );

  expect(diff.patch).toContain("-reviewed");
  expect(diff.patch).toContain("+reworked");
  expect(diff.patch).not.toContain("worktree");
});

test("historical file reads preserve literal paths and reject non-text or incomplete results", async (): Promise<void> => {
  const { agent, cli, root, params, signal } = await setup();
  const path: string = "subfolder/[中] - notes.txt";
  const text: string = "\ufeff标题\r\nline two";
  const binary: string = "binary";
  const large: string = "quotes";

  await mkdir(join(root, "subfolder"));
  await writeFile(join(root, path), text);
  await writeFile(join(root, binary), Buffer.from("header\0bytes"));
  await writeFile(join(root, large), '"'.repeat(agentLimits.resultBytes));
  await cli("add", ".");
  await cli("commit", "-m", "original files");
  const commitOid: string = (await cli("rev-parse", "HEAD")).trim();
  const treeOid: string = (await cli("rev-parse", "HEAD^{tree}")).trim();

  await cli("rm", "--", path);
  await cli("commit", "-m", "remove from tree");
  const removed: string = (await cli("rev-parse", "HEAD")).trim();
  const request = { ...params, commitOid, path };

  expect(await agent.dispatch("git.commitFile", request, signal)).toEqual({ text });

  await expect(
    agent.dispatch("git.commitFile", { ...request, commitOid: removed }, signal),
  ).rejects.toMatchObject({ code: "not_found" });

  await expect(
    agent.dispatch("git.commitFile", { ...request, repoId: "absent" }, signal),
  ).rejects.toMatchObject({ code: "not_found" });

  await expect(
    agent.dispatch("git.commitFile", { ...request, commitOid: treeOid }, signal),
  ).rejects.toMatchObject({ code: "io_error" });

  for (const input of [
    { path: binary, code: "unsupported" },
    { path: "subfolder", code: "unsupported" },
    { path: large, code: "limit_exceeded" },
    { path: "../outside", code: "invalid_argument" },
    { path: ".", code: "invalid_argument" },
  ]) {
    await expect(
      agent.dispatch("git.commitFile", { ...request, path: input.path }, signal),
    ).rejects.toMatchObject({ code: input.code });
  }
});

test("working diff versions identify the index and patch, and discard rechecks the confirmed file", async (): Promise<void> => {
  const { agent, cli, root, params, signal } = await setup();
  const path: string = "file.txt";
  const file: string = join(root, path);
  const target: RpcParams<"git.diff"> = { ...params, side: "worktree", path, status: "M" };
  const text: string = "reviewed\n";

  await writeFile(file, text);
  const first = await agent.dispatch("git.diff", target, signal);

  const request: RpcParams<"git.review"> = {
    ...params,
    paths: [path],
    scope: "worktree",
  };

  await writeFile(file, "modified\n");
  const newer = await agent.dispatch("git.diff", target, signal);

  expect(newer.version).not.toBe(first.version);

  await writeFile(file, text);
  const reverted = await agent.dispatch("git.diff", target, signal);

  expect(reverted.version).toBe(first.version);
  const review = await agent.dispatch("git.review", request, signal);

  await writeFile(file, "modified\n");

  await expect(
    agent.dispatch(
      "git.discard",
      {
        ...params,
        paths: review.paths,
        scope: "worktree",
        reviewToken: review.reviewToken,
      },
      signal,
    ),
  ).rejects.toMatchObject({ code: "conflict" });

  expect(await readFile(file, "utf8")).toBe("modified\n");

  await cli("add", path);
  await writeFile(file, text);
  const differentSource = await agent.dispatch("git.diff", target, signal);

  expect(differentSource.version).not.toBe(first.version);
});

test("a new untracked file is reviewed separately from a staged deletion at the same path", async (): Promise<void> => {
  const { agent, root, cli, params, signal } = await setup();
  const path: string = "file.txt";
  const file: string = join(root, path);

  await cli("rm", "--cached", path);
  await writeFile(file, "new\n");

  const staged = await agent.dispatch("git.diffFiles", { ...params, side: "staged" }, signal);
  const working = await agent.dispatch("git.diffFiles", { ...params, side: "worktree" }, signal);

  expect(staged.files).toMatchObject([{ path, status: "D" }]);
  expect(working.files).toMatchObject([{ path, status: "?" }]);

  const removed = await agent.dispatch(
    "git.diff",
    { ...params, side: "staged", path, status: "D" },
    signal,
  );

  expect(removed.summary).toMatchObject({ path, status: "D", additions: 0, deletions: 1 });
  const target = { ...params, side: "worktree", path, status: "?" };
  const fresh = await agent.dispatch("git.diff", target, signal);

  expect(fresh.summary).toMatchObject({ path, status: "?", additions: 1, deletions: 0 });

  const request: RpcParams<"git.review"> = {
    ...params,
    paths: [path],
    scope: "worktree",
  };

  const review = await agent.dispatch("git.review", request, signal);

  expect(review.summary).toEqual([{ path, action: "delete" }]);
  await writeFile(file, "newer\n");

  await expect(
    agent.dispatch("git.discard", { ...request, reviewToken: review.reviewToken }, signal),
  ).rejects.toMatchObject({ code: "conflict" });

  expect(await readFile(file, "utf8")).toBe("newer\n");

  await cli("add", path);

  await expect(agent.dispatch("git.diff", target, signal)).rejects.toMatchObject({
    code: "conflict",
  });
});

test("stage takes the disk contents at execution and unstage keeps later disk edits", async (): Promise<void> => {
  const { root, agent, cli, signal, params } = await setup();
  const path = "file.txt";
  const file = join(root, path);

  await writeFile(file, "first draft\n");
  const request = await indexRequest(agent, params, "stage", [path]);

  await writeFile(file, "ready for review\n");

  expect(await agent.dispatch("git.stage", request, signal)).toEqual({ changedPaths: [path] });
  expect(await cli("show", ":file.txt")).toBe("ready for review\n");
  const unstage = await indexRequest(agent, params, "unstage", [path]);

  await writeFile(file, "follow-up edit\n");
  expect(await agent.dispatch("git.unstage", unstage, signal)).toEqual({ changedPaths: [path] });
  expect(await cli("show", ":file.txt")).toBe("original\n");
  expect(await readFile(file, "utf8")).toBe("follow-up edit\n");
});

test.each(["worktree", "all"] as const)(
  "discard of %s refuses same-sized new contents after confirmation",
  async (scope): Promise<void> => {
    const { root, agent, cli, signal, params } = await setup();
    const path = "file.txt";
    const file = join(root, path);

    await writeFile(file, "version in index\n");
    await cli("add", path);
    await writeFile(file, "draft one\n");
    const review = await agent.dispatch("git.review", { ...params, paths: [path], scope }, signal);

    await writeFile(file, "draft two\n");

    await expect(
      agent.dispatch(
        "git.discard",
        {
          ...params,
          paths: review.paths,
          scope,
          reviewToken: review.reviewToken,
        },
        signal,
      ),
    ).rejects.toMatchObject({ code: "conflict" });

    expect(await readFile(file, "utf8")).toBe("draft two\n");
    expect(await cli("show", ":file.txt")).toBe("version in index\n");
  },
);
