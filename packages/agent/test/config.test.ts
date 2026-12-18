import { tmpdir } from "node:os";
import { afterEach, expect, test, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { agentConfig, agentPaths } from "../src/config.js";
import { msysPath, sessionFiles } from "@kiteline/shared/terminal/node";
import { checkRunDir, sessionIdBytes } from "../src/terminal/paths.js";

afterEach(() => vi.unstubAllEnvs());

test("paths use environment directories without reading Shell configuration", async () => {
  const root = await mkdtemp(join(tmpdir(), "kiteline-config-paths-"));

  vi.stubEnv("KITELINE_AGENT_HOME", root);
  vi.stubEnv("KITELINE_AGENT_RUN_DIR", join(root, "other"));
  try {
    await writeFile(join(root, "config.json"), "not JSON");
    expect((await agentPaths()).runDir).toBe(join(root, "other"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the full runtime socket path accepts 103 UTF-8 bytes and rejects 104", () => {
  const id = "0".repeat(sessionIdBytes * 2);

  for (const name of ["runtime", "运行目录😀"]) {
    const prefix = join(tmpdir(), name);

    const socketBytes = (path: string) =>
      Buffer.byteLength(process.platform === "win32" ? msysPath(path) : path);

    const overhead = socketBytes(sessionFiles(join(prefix, id)).socket);
    const runDir = prefix + "a".repeat(103 - overhead);
    const socket = sessionFiles(join(runDir, id)).socket;

    expect(socketBytes(socket)).toBe(103);
    expect(() => checkRunDir(runDir)).not.toThrow();

    expect(() => checkRunDir(runDir + "a")).toThrowError(
      "KITELINE_AGENT_RUN_DIR is too long; configure a shorter user-writable directory",
    );
  }
});

test("configuration bounds timers and task capacity without limiting transfer bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "kiteline-timer-config-"));

  vi.stubEnv("KITELINE_AGENT_HOME", root);
  vi.stubEnv("KITELINE_AGENT_RUN_DIR", join(root, "run"));
  try {
    const configure = (limits: object) =>
      writeFile(join(root, "config.json"), JSON.stringify({ limits }));

    for (const key of ["rpcTimeout", "searchTimeout", "gitWriteTimeout"] as const) {
      const maximum = key === "rpcTimeout" ? 2147482647 : 2147483647;

      await configure({ [key]: maximum });
      expect((await agentConfig()).limits[key]).toBe(maximum);
      await configure({ [key]: maximum + 1 });
      await expect(agentConfig()).rejects.toMatchObject({ code: "invalid_argument" });
    }

    await configure({ transferBytes: 2147483648 });
    expect((await agentConfig()).limits.transferBytes).toBe(2147483648);
    await configure({ tasksPerDevice: 300 });
    expect((await agentConfig()).limits.tasksPerDevice).toBe(300);
    await configure({ tasksPerDevice: 301 });
    await expect(agentConfig()).rejects.toMatchObject({ code: "invalid_argument" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
