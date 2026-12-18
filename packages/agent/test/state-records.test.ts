import { tmpdir } from "node:os";
import { expect, test, vi } from "vitest";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { TemporaryFiles } from "../src/files/temporary.js";
import { readInstallation } from "../src/install/paths.js";
import { unixInstallationLayout } from "../src/install/layout.js";

test("unreadable temporary records are logged and ignored; readable residual paths are removed", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "kiteline-temporary-records-"));
  const owner = new TemporaryFiles(root);

  try {
    const signal = new AbortController().signal;

    await owner.load();
    const pending = await owner.create(root, signal);

    await pending.write(Buffer.from("pending"), signal);
    await pending.handle.close();
    await owner.close();
    const path = join(root, "temporary-files.json");
    const valid = await fs.readFile(path, "utf8");
    const [record] = JSON.parse(valid) as { name: string; parent: string }[];
    const pendingPath = join(record!.parent, record!.name);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    for (const content of ["", "null"]) {
      await fs.writeFile(path, content);
      const restored = new TemporaryFiles(root);

      try {
        await restored.load();
      } finally {
        await restored.close();
      }

      expect(await fs.readFile(path, "utf8")).toBe(content);
      expect(await fs.readFile(pendingPath, "utf8")).toBe("pending");
    }

    expect(logged).toHaveBeenCalledTimes(2);
    logged.mockRestore();
    await fs.writeFile(path, valid);
    const restored = new TemporaryFiles(root);

    try {
      await restored.load();
      await restored.close();
      await expect(fs.readFile(pendingPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(JSON.parse(await fs.readFile(path, "utf8"))).toEqual([]);
    } finally {
      await restored.close();
    }
  } finally {
    await owner.close();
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
