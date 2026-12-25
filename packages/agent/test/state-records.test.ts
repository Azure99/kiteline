import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Agent } from "../src/agent.js";
import { testConfig } from "./support/config.js";
import { listFileSource } from "./support/file-source.js";
import { readInstallation } from "../src/install/paths.js";
import { unixInstallationLayout } from "../src/install/layout.js";

test("startup and copy leave old temporary records and their reused paths untouched", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "kl-write-"));
  const workspace = join(root, "workspace");
  const ledger = join(root, "temporary-files.json");
  const name = `.kiteline-${randomUUID()}.tmp`;
  const records = JSON.stringify([{ parent: workspace, name }]);

  const agent = new Agent(testConfig(root), {
    deviceId: "test",
    deviceToken: "test",
    server: "http://127.0.0.1:1",
  });

  try {
    await fs.mkdir(agent.config.runDir);
    await fs.mkdir(workspace);
    await fs.writeFile(ledger, records);
    await fs.writeFile(join(workspace, name), "replacement");
    await fs.writeFile(join(workspace, "source"), "content");
    await agent.start();
    const { id } = await agent.metadata.add(workspace);
    const source = await listFileSource(agent, id, "source");

    await agent.dispatch(
      "files.copy",
      {
        workspaceId: id,
        items: [{ source, targetPath: "copy", collision: "error" }],
      },
      new AbortController().signal,
    );

    await agent.close();
    expect(await fs.readFile(join(workspace, "copy"), "utf8")).toBe("content");
    expect(await fs.readFile(join(workspace, name), "utf8")).toBe("replacement");
    expect(await fs.readFile(ledger, "utf8")).toBe(records);
  } finally {
    await agent.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("installation records distinguish a missing file from damaged current data", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "kiteline-installation-record-"));
  const path = join(root, "installation.json");
  const read = fs.readFile;

  const reader = vi
    .spyOn(fs, "readFile")
    .mockImplementation(((file, options) =>
      read(
        file === unixInstallationLayout.recordFile ? path : file,
        options,
      )) as typeof fs.readFile);

  syncBuiltinESMExports();
  try {
    expect(await readInstallation()).toBeUndefined();
    const value = { user: "kiteline", uid: 1000, gid: 1000, home: root };

    await fs.writeFile(path, JSON.stringify(value));
    expect(await readInstallation()).toEqual(value);
    for (const content of [
      "",
      "{",
      "null",
      "false",
      "0",
      "{}",
      JSON.stringify({ ...value, home: "relative" }),
    ]) {
      await fs.writeFile(path, content);
      await expect(readInstallation()).rejects.toThrow(unixInstallationLayout.recordFile);
      expect(await fs.readFile(path, "utf8")).toBe(content);
    }
  } finally {
    reader.mockRestore();
    syncBuiltinESMExports();
    await fs.rm(root, { recursive: true, force: true });
  }
});
