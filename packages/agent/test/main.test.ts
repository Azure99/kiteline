import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";
import { appVersion } from "@kiteline/shared/protocol";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

async function directory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "kiteline-agent-main-"));

  roots.push(root);

  return root;
}

function cli(root: string, args: string[]) {
  return promisify(execFile)(process.execPath, [resolve("packages/agent/dist/main.js"), ...args], {
    env: {
      ...process.env,
      KITELINE_AGENT_HOME: join(root, "data"),
      KITELINE_AGENT_RUN_DIR: join(root, "run"),
    },
    timeout: 5000,
  });
}

test("root help and version work without creating agent directories", async () => {
  const root = await directory();
  const help = await cli(root, []);

  expect(help.stdout).toContain("Usage: kiteline-agent");
  expect(help.stdout.split("\n")[0]).toBe("Agent workflows: run kiteline-agent guide.");
  expect(help.stdout).toContain("terminal create");
  expect(help.stdout).toContain("schedule create");
  expect(help.stdout).toContain("uninstall [--yes]");
  if (process.platform === "win32") {
    expect(help.stdout).toContain("install --user USER [--data-dir PATH] [--run-dir PATH]");
    expect(help.stdout).toContain("upgrade --archive RELEASE.zip [--yes]");
  } else {
    expect(help.stdout).toContain("upgrade --archive RELEASE.tar.gz [--yes]");
  }

  expect(help.stderr).toBe("");
  for (const option of ["--help", "-h"]) {
    expect(await cli(root, [option])).toEqual(help);
  }

  expect(await cli(root, ["--version"])).toMatchObject({
    stdout: `${appVersion}\n`,
    stderr: "",
  });

  expect(await readdir(root)).toEqual([]);
});

test("root help and version reject unknown commands and extra arguments", async () => {
  const root = await directory();

  for (const args of [
    ["nonsense"],
    ["nonsense", "--version"],
    ["--help", "unexpected"],
    ["-h", "unexpected"],
    ["--version", "unexpected"],
    ["--version", "--help"],
  ]) {
    const failure = await cli(root, args).catch((error: unknown) => error);

    expect(failure).toMatchObject({
      code: 2,
      stdout: "",
      stderr: expect.stringMatching(/^failed \[invalid_argument\]/),
    });

    expect(failure).toHaveProperty("stderr", expect.not.stringMatching(/^\s+at /m));
  }

  expect(await readdir(root)).toEqual([]);
});

test.each([["--session", "s"], ["--device", "d"], ["--json"], ["--version"], ["--"]])(
  "local --version rejects additional recognized options %j",
  async (...options) => {
    const root = await directory();
    const failure = await cli(root, ["--version", ...options]).catch((error: unknown) => error);

    expect(failure).toHaveProperty("code", 2);
    if (options.includes("--json")) {
      expect(failure).toHaveProperty(
        "stdout",
        expect.stringContaining('"code":"invalid_argument"'),
      );
    } else {
      expect(failure).toMatchObject({
        stdout: "",
        stderr: expect.stringMatching(/^failed \[invalid_argument\]/),
      });
    }

    expect(await readdir(root)).toEqual([]);
  },
);

test.each(["check", "run"])(
  "%s classifies local configuration before checking or starting",
  async (command) => {
    for (const configuration of ['{"shell":"relative-shell"}', "{broken"]) {
      for (const structured of command === "check" ? [true, false] : [false]) {
        const root = await directory();

        await mkdir(join(root, "data"));
        await writeFile(join(root, "data", "config.json"), configuration);

        const failure = await cli(root, [command, ...(structured ? ["--json"] : [])]).catch(
          (error: unknown) => error,
        );

        expect(failure).toHaveProperty("code", 2);
        if (structured) {
          expect(failure).toHaveProperty("stdout", expect.stringContaining('"outcome":"failed"'));
        } else {
          expect(failure).toMatchObject({
            stdout: "",
            stderr: expect.stringMatching(/^failed \[/),
          });
        }

        expect(await readdir(root)).toEqual(["data"]);
        expect(await readdir(join(root, "data"))).toEqual(["config.json"]);
      }
    }
  },
);

test("a check operation failure after valid configuration still exits 1", async () => {
  const root = await directory();

  await mkdir(join(root, "data"));

  await writeFile(
    join(root, "data", "config.json"),
    JSON.stringify({ shell: join(root, "missing-shell") }),
  );

  const failure = await cli(root, ["check", "--json"]).catch((error: unknown) => error);

  expect(failure).toMatchObject({ code: 1, stderr: "" });
  expect(failure).toHaveProperty("stdout", expect.stringContaining("Setup checks failed"));
});

test.each(["run", "check", "doctor"])(
  "%s help is offline and unexpected arguments do not create directories",
  async (command) => {
    const root = await directory();
    const help = await cli(root, [command, "--help"]);

    expect(help.stdout).toContain(command);
    expect(help.stderr).toBe("");
    for (const tail of ["--version", "unexpected"]) {
      const failure = await cli(root, [command, tail]).catch((error: unknown) => error);

      expect(failure).toMatchObject({
        code: 2,
        stdout: "",
        stderr: expect.stringMatching(/^failed \[invalid_argument\]/),
      });

      expect(failure).toHaveProperty("stderr", expect.not.stringMatching(/^\s+at /m));
    }

    expect(await readdir(root)).toEqual([]);
  },
);

test("run rejects JSON before starting the agent or creating directories", async () => {
  const root = await directory();

  await expect(cli(root, ["run", "--json"])).rejects.toMatchObject({
    code: 2,
    stdout:
      JSON.stringify({
        outcome: "failed",
        error: { code: "invalid_argument", message: "run does not accept --json" },
      }) + "\n",
    stderr: "",
  });

  expect(await readdir(root)).toEqual([]);
});

test("subcommands handle version arguments with their existing exit codes", async () => {
  const root = await directory();

  await expect(cli(root, ["schedule", "list", "--version"])).rejects.toMatchObject({
    code: 2,
    stdout: "",
    stderr: expect.stringContaining("--version"),
  });

  await expect(cli(root, ["upgrade", "--archive", "--version"])).rejects.toMatchObject({
    code: process.platform === "win32" ? 1 : 2,
    stdout: "",
    stderr: expect.stringContaining(
      process.platform === "win32" ? "kiteline-agent.ps1" : "--archive",
    ),
  });

  expect(await readdir(root)).toEqual([]);
});

test.each([
  ["bind", "--help"],
  ["bind", "--bogus"],
  ["bind"],
  ["bind", "--server"],
  ["bind", "--server", "foo"],
  ["bind", "--server", "ftp://example.test"],
  ...(process.platform === "win32"
    ? []
    : [["install"], ["upgrade"], ["install", "--help"], ["uninstall", "unexpected"]]),
])("invalid subcommand arguments %s fail without a stack or state changes", async (...args) => {
  const root = await directory();
  const failure = await cli(root, args).catch((error: unknown) => error);

  expect(failure).toMatchObject({ code: 2, stdout: "" });
  expect(failure).toHaveProperty("stderr", expect.not.stringMatching(/^\s+at /m));
  expect(await readdir(root)).toEqual([]);
});
