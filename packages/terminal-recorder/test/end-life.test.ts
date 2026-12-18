import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { expect, onTestFinished, test, vi } from "vitest";
import type { RecorderMessage } from "@kiteline/shared/protocol/ipc";
import { readLines } from "@kiteline/shared/protocol/stdio";
import { msysDirectory, tmux, tmuxServerMissing } from "@kiteline/shared/terminal/node";
import { RecordedSession } from "../src/session.js";
import {
  terminalDirectory,
  removeTerminalDirectory,
  terminalShell,
  prepareTerminal,
  finishingNodeCommand,
} from "./support/terminal.js";

const transport = vi.hoisted(() => ({ dropped: 0, wrapped: 0 }));

vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();

  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const child = actual.spawn(...args);

      if (Array.isArray(args[1]) && args[1].includes("-C")) {
        if (!child.stdout) {
          throw new Error("Expected piped stdout from the tmux control client");
        }

        Object.defineProperty(child, "stdout", { value: withholdLife(child.stdout) });
      }

      return child;
    },
  };
});

vi.mock("@kiteline/shared/windows/job", async (original) => {
  const actual = await original<typeof import("@kiteline/shared/windows/job")>();

  return {
    ...actual,
    spawnJob: async (...args: Parameters<typeof actual.spawnJob>) => {
      const job = await actual.spawnJob(...args);

      if (args[0] === join(msysDirectory, "usr/bin/script.exe")) {
        if (!job.stdout) {
          throw new Error("Expected piped stdout from the Windows control client");
        }

        Object.defineProperty(job, "stdout", { value: withholdLife(job.stdout) });
      }

      return job;
    },
  };
});

function withholdLife(stdout: Readable): PassThrough {
  transport.wrapped++;
  const delivered = new PassThrough();

  readLines(
    stdout,
    (line) => {
      if (line.toString().startsWith("%subscription-changed life ")) {
        transport.dropped++;
      } else {
        delivered.write(Buffer.concat([line, Buffer.from("\n")]));
      }
    },
    (error) => delivered.destroy(error),
  );

  stdout.on("end", () => delivered.end());

  return delivered;
}

test.each([7, ...(process.platform === "win32" ? [0xc0000005] : [])])(
  "end reads an already dead pane before its withheld life notification (%s)",
  async (exitCode) => {
    const directory = await terminalDirectory();

    onTestFinished(() => removeTerminalDirectory(directory));
    const root = join(directory, "session");

    await mkdir(root);

    const command = finishingNodeCommand(
      `
      const fs = require("node:fs");
      fs.writeFileSync("ready", "ready");
      const timer = setInterval(() => {
        if (!fs.existsSync("go")) return;
        clearInterval(timer);
        process.stdout.write("NATURAL LAST", () => process.exit(Number(process.argv[1])));
      }, 10);
    `,
      [String(exitCode)],
    );

    const options = {
      type: "create" as const,
      sessionId: "natural-before-end",
      workspaceId: "workspace",
      socket: join(root, "tmux.sock"),
      workspacePath: root,
      shell: terminalShell,
      command,
      cols: 80,
      rows: 24,
      historyLines: 100,
    };

    const stop = await prepareTerminal(options);

    onTestFinished(stop);

    onTestFinished(async () => {
      try {
        await tmux(options.socket, ["kill-server"]);
      } catch (error) {
        if (!tmuxServerMissing(error)) {
          throw error;
        }
      }
    });

    const messages: RecorderMessage[] = [];
    const wrappedBefore = transport.wrapped;

    const session = new RecordedSession(
      options,
      { terminalInputBytes: 65536 },
      (message) => {
        messages.push(message);

        return true;
      },
      () => {},
    );

    onTestFinished(() => session.close());
    await session.start();
    expect(transport.wrapped).toBe(wrappedBefore + 1);

    await expect
      .poll(() => readFile(join(root, "ready"), "utf8"), { timeout: 10000 })
      .toBe("ready");

    const droppedBefore = transport.dropped;

    await writeFile(join(root, "go"), "go");

    await expect
      .poll(
        async () => (await tmux(options.socket, ["display-message", "-p", "#{pane_dead}"])).trim(),
        { timeout: 10000 },
      )
      .toBe("1");

    await expect.poll(() => transport.dropped, { timeout: 5000 }).toBeGreaterThan(droppedBefore);
    expect(messages.some((message) => message.type === "ended")).toBe(false);
    await session.end();
    const endings = messages.filter((message) => message.type === "ended");

    expect(endings).toHaveLength(1);
    expect(endings[0]).toMatchObject({ result: { reason: "ended", exitCode, explicit: false } });
    expect(JSON.stringify(endings[0])).toContain("NATURAL LAST");
  },
  15000,
);

test("explicit end returns its recorded screen without a recording fault", async () => {
  const directory = await terminalDirectory();

  const options = {
    type: "create" as const,
    sessionId: "explicit-end",
    workspaceId: "workspace",
    socket: join(directory, "tmux.sock"),
    workspacePath: directory,
    shell: terminalShell,
    cols: 80,
    rows: 24,
    historyLines: 100,
  };

  const stop = await prepareTerminal(options);
  const messages: RecorderMessage[] = [];

  const session = new RecordedSession(
    options,
    { terminalInputBytes: 65536 },
    (message) => {
      messages.push(message);

      return true;
    },
    () => {},
  );

  onTestFinished(async () => {
    try {
      await session.close();
      try {
        await tmux(options.socket, ["kill-server"]);
      } catch (error) {
        if (!tmuxServerMissing(error)) {
          throw error;
        }
      }
    } finally {
      await stop();
      await removeTerminalDirectory(directory);
    }
  });

  await session.start();
  await session.end();
  const endings = messages.filter((message) => message.type === "ended");

  expect(endings).toHaveLength(1);

  expect(endings[0]?.result).toMatchObject({
    reason: "ended",
    explicit: true,
    exitCode: null,
    snapshot: { rows: 24, cols: 80 },
  });

  expect(endings[0]?.result).not.toHaveProperty("snapshotError");
});
