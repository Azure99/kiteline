import { execFile, type PromiseWithChild } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { vi } from "vitest";
import { indexRenameSource, type GitStatus } from "@kiteline/shared/protocol";
import { CursorBudget } from "../../src/cursor-budget.js";
import { Repositories } from "../../src/git/repos.js";
import type { MetadataStore } from "../../src/metadata.js";

const exec = promisify(execFile);

export async function isolateGitEnvironment(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "kiteline-git-env-"));

  // Git uses HOME; native Windows Known Folders require the real USERPROFILE.
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_GLOBAL", undefined);

  return home;
}

export async function gitRepoFixture(
  root: string,
): Promise<(...args: string[]) => PromiseWithChild<{ stdout: string; stderr: string }>> {
  const cli = (...args: string[]) => exec("git", args, { cwd: root });

  await cli("init");
  await cli("symbolic-ref", "HEAD", "refs/heads/main");
  await cli("config", "core.autocrlf", "false");
  // Serialization-budget fixtures deliberately exceed Git for Windows' default path limit.
  if (process.platform === "win32") {
    await cli("config", "core.longpaths", "true");
  }

  await cli("config", "user.name", "Kiteline Test");
  await cli("config", "user.email", "kiteline@example.test");

  return cli;
}

export async function workspaceFixture(root: string, metadata: MetadataStore) {
  const workspace = await metadata.add(root);

  const repos = new Repositories(metadata, new CursorBudget());

  const found = await repos.discover(workspace.id, undefined, new AbortController().signal);

  return { workspace, repos, repo: found.repos[0]! };
}

export function gitFilename(names: { windows: string; posix: string }): string {
  return process.platform === "win32" ? names.windows : names.posix;
}

export function selectChanges(
  status: GitStatus,
  paths: string[],
  action: "stage" | "unstage",
): Map<string, string> {
  const selected = new Map<string, string>();

  for (const path of paths) {
    const token = action === "stage" ? "stageToken" : "unstageToken";
    let entry = status.entries.find((item) => item.path === path && item[token]);

    if (!entry && action === "unstage") {
      entry = status.entries.find((item) => indexRenameSource(item) === path);
    }

    if (!entry?.[token]) {
      throw new Error(`No ${action} target for ${path}`);
    }

    selected.set(path, entry[token]);
  }

  return selected;
}
