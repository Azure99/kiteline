import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";
import { shellQuote, powershellQuote } from "@kiteline/shared/template";
import {
  commandLine,
  commandVerification,
  parse,
  waitContinuation,
} from "@kiteline/shared/node/cli";

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function execute(command: string): Promise<unknown> {
  const root = await mkdtemp(join(tmpdir(), "kiteline-verification-"));

  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const script = resolve(import.meta.dirname, "support/parse-command.mjs");

  for (const launcher of ["kiteline", "kiteline-agent"]) {
    if (process.platform === "win32") {
      await writeFile(
        join(root, `${launcher}.ps1`),
        `& ${powershellQuote(process.execPath)} ${powershellQuote(script)} @args\nexit $LASTEXITCODE\n`,
      );
    } else {
      await writeFile(
        join(root, launcher),
        `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`,
        { mode: 0o755 },
      );
    }
  }

  const env = { ...process.env, PATH: `${root}${delimiter}${process.env.PATH}` };

  const result =
    process.platform === "win32"
      ? await promisify(execFile)(
          "powershell.exe",
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command],
          { env },
        )
      : await promisify(execFile)("/bin/sh", ["-c", command], { env });

  return JSON.parse(result.stdout);
}

test.each([
  "--help",
  "-value",
  "--contains=other",
  "-with 'quotes' and $spaces",
  "don't",
  "left‘quote",
  "don’t",
  "low‚quote",
  "reverse‛quote",
  "中文 'ASCII' ‘排版’ ‚low‛ don’t $value",
])(
  "printed wait retains the literal contains value %s through the shell and parser",
  async (contains) => {
    const command = waitContinuation(
      "remote",
      { deviceId: "-device", workspaceId: "--workspace", sessionId: "--session" },
      { mode: "contains", contains, timeoutMs: 50, tail: 2, attrs: true },
      { json: true },
    );

    expect(await execute(command)).toMatchObject({
      command: "terminal wait",
      target: { device: "-device", workspace: "--workspace", session: "--session" },
      params: { mode: "contains", contains, timeoutMs: 50, tail: 2, attrs: true },
      json: true,
    });
  },
);

test.each([
  "--help",
  "-folder/file",
  "-with 'quotes' and $spaces",
  "don’t.txt",
  "中文 'ASCII' ‘排版’ ‚low‛.txt",
])(
  "printed upload verification retains the literal path %s through the shell and parser",
  async (path) => {
    const plan = parse(["files", "upload", "--file", "source", "--", path]);

    const { verification } = commandVerification("remote", plan, {
      deviceId: "d",
      workspaceId: "w",
    });

    expect(await execute(verification)).toMatchObject({
      command: "web url",
      path,
      target: { device: "d", workspace: "w" },
      json: true,
    });
  },
);

test.each(["--help", "-h", "-run", "regular_run"])(
  "printed schedule verification retains the positional run ID %s",
  async (runId) => {
    const command = commandLine("local", ["schedule", "status", runId]);

    expect(await execute(command)).toEqual({ method: "runs.get", params: { runId } });
  },
);
