import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  recorderShutdown,
  type CreateTerminal,
  type RecorderMessage,
  type TerminalIdentity,
} from "@kiteline/shared/protocol/ipc";
import { readLines } from "@kiteline/shared/protocol/stdio";
import {
  msysDirectory,
  tmux,
  tmuxServerMissing,
  tmuxSession,
} from "@kiteline/shared/terminal/node";
import { RecordedSession } from "../src/session.js";
import {
  terminalDirectory,
  removeTerminalDirectory,
  terminalShell,
  prepareTerminal,
  finishingNodeCommand,
} from "./support/terminal.js";

interface LifeTransport {
  dropped: number;
  wrapped: number;
  deliverDeath?: () => void;
}

const transport: LifeTransport = vi.hoisted((): LifeTransport => ({ dropped: 0, wrapped: 0 }));
const lifeNotificationTimeoutMs: number = 5_000;
const naturalExitTestTimeoutMs: number = 15_000;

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
  delete transport.deliverDeath;
  const delivered: PassThrough = new PassThrough();

  readLines(
    stdout,
    (line: Buffer): void => {
      const text: string = line.toString();

      if (text.startsWith("%subscription-changed life ")) {
        transport.dropped++;
        if (/ : 1(?: \d*)?$/.test(text)) {
          transport.deliverDeath = (): void => {
            delivered.write(Buffer.concat([line, Buffer.from("\n")]));
          };
        }
      } else {
        delivered.write(Buffer.concat([line, Buffer.from("\n")]));
      }
    },
    (error) => delivered.destroy(error),
  );

  stdout.on("end", () => delivered.end());

  return delivered;
}

interface NaturalExit {
  root: string;
  socket: string;
  paneId: string;
  messages: RecorderMessage[];
  session: RecordedSession;
}

async function startProgramWaitingForExitFile(exitCode: number): Promise<NaturalExit> {
  const directory: string = await terminalDirectory();

  onTestFinished((): Promise<void> => removeTerminalDirectory(directory));
  const root: string = join(directory, "session");

  await mkdir(root);

  const command: string = finishingNodeCommand(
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

  const options: CreateTerminal & { type: "create" } = {
    type: "create",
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

  const stop: () => Promise<void> = await prepareTerminal(options);

  onTestFinished(stop);

  onTestFinished(async (): Promise<void> => {
    try {
      await tmux(options.socket, ["kill-server"]);
    } catch (error) {
      if (!tmuxServerMissing(error)) {
        throw error;
      }
    }
  });

  const messages: RecorderMessage[] = [];
  const wrappedBefore: number = transport.wrapped;

  const session: RecordedSession = new RecordedSession(
    options,
    { terminalInputBytes: 65536 },
    (message: RecorderMessage): boolean => {
      messages.push(message);

      return true;
    },
    () => {},
  );

  onTestFinished((): Promise<void> => session.close());
  const identity: TerminalIdentity = await session.start();

  expect(transport.wrapped).toBe(wrappedBefore + 1);

  await expect.poll(() => readFile(join(root, "ready"), "utf8"), { timeout: 10000 }).toBe("ready");

  return { root, socket: options.socket, paneId: identity.paneId, messages, session };
}

const notificationTimings = [
  "received",
  "withheld",
  "received during a stalled exit check",
  "received before the control connection drops",
] as const;

test.each(notificationTimings)(
  "recorder shutdown drains queued output with the natural exit notification %s",
  async (notification: (typeof notificationTimings)[number]): Promise<void> => {
    const exitCode: number = 8;

    const { root, socket, messages, session }: NaturalExit =
      await startProgramWaitingForExitFile(exitCode);

    let resume!: () => void;

    const blocked: Promise<void> = new Promise<void>((resolve): void => {
      resume = resolve;
    });

    onTestFinished((): void => resume());

    const precedingOutput: Promise<void> = session.model.ordered((): Promise<void> => blocked);

    await writeFile(join(root, "go"), "go");

    const deliverDeath: () => void = await vi.waitUntil(
      (): (() => void) | undefined => transport.deliverDeath,
      { timeout: lifeNotificationTimeoutMs },
    );

    if (notification === "received") {
      deliverDeath();
    }

    if (notification === "received before the control connection drops") {
      deliverDeath();
      await tmux(socket, ["kill-server"]);

      await vi.waitUntil((): boolean => session.control.signal.aborted, {
        timeout: lifeNotificationTimeoutMs,
      });
    }

    const closing: Promise<void> = session.close({
      type: "shutdown",
      controlDeadline: AbortSignal.timeout(recorderShutdown.controlCloseMs),
    });

    if (notification === "received during a stalled exit check") {
      deliverDeath();
      // Withhold the query reply and keep the model blocked until control has shut down.
      session.control.setPaused(true);

      await vi.waitUntil((): boolean => session.control.signal.aborted, {
        timeout: naturalExitTestTimeoutMs,
      });
    }

    resume();
    await precedingOutput;
    await closing;

    const outcomes: RecorderMessage[] = messages.filter(
      (message: RecorderMessage): boolean => message.type === "ended" || message.type === "fault",
    );

    expect(outcomes).toMatchObject([
      {
        type: "ended",
        result: {
          exitCode,
          explicit: false,
          snapshot: {
            screen: expect.arrayContaining([
              expect.objectContaining({ text: expect.stringContaining("NATURAL LAST") }),
            ]),
          },
        },
      },
    ]);
  },
  naturalExitTestTimeoutMs,
);

test.each([7, ...(process.platform === "win32" ? [0xc0000005] : [])])(
  "end reads an already dead pane and its queued output before the life notification (%s)",
  async (exitCode: number): Promise<void> => {
    const { root, session, socket, messages }: NaturalExit =
      await startProgramWaitingForExitFile(exitCode);

    const droppedBefore: number = transport.dropped;

    session.control.setPaused(true);
    await writeFile(join(root, "go"), "go");

    await expect
      .poll(async () => (await tmux(socket, ["display-message", "-p", "#{pane_dead}"])).trim(), {
        timeout: 10000,
      })
      .toBe("1");

    await expect
      .poll((): number => transport.dropped, { timeout: lifeNotificationTimeoutMs })
      .toBeGreaterThan(droppedBefore);

    expect(messages.some((message) => message.type === "ended")).toBe(false);
    const ending: Promise<void> = session.end();

    // Let the end request run while the program's final output is still in the control pipe.
    await setImmediate();

    session.control.setPaused(false);
    await ending;
    const endings = messages.filter((message) => message.type === "ended");

    expect(endings).toHaveLength(1);
    expect(endings[0]).toMatchObject({ result: { reason: "ended", exitCode, explicit: false } });
    expect(JSON.stringify(endings[0])).toContain("NATURAL LAST");
    expect(endings[0]?.result).not.toHaveProperty("snapshotError");
  },
  naturalExitTestTimeoutMs,
);

test(
  "explicit end still stops the program and reports a screen gap if the control reader stalls",
  async (): Promise<void> => {
    const { messages, session }: NaturalExit = await startProgramWaitingForExitFile(0);

    session.control.setPaused(true);
    await session.end();

    const outcomes: RecorderMessage[] = messages.filter(
      (message: RecorderMessage): boolean => message.type === "ended" || message.type === "fault",
    );

    expect(outcomes).toMatchObject([
      {
        type: "ended",
        result: {
          reason: "ended",
          explicit: true,
          exitCode: null,
          snapshotError: {
            code: "recording_unavailable",
            message: expect.stringContaining("timed out"),
          },
        },
      },
    ]);
  },
  naturalExitTestTimeoutMs,
);

test.each(["shutdown", "end"] as const)(
  "%s reports an unreadable final state when the recorded pane disappears",
  async (action: "shutdown" | "end"): Promise<void> => {
    const { session, messages, socket, paneId }: NaturalExit =
      await startProgramWaitingForExitFile(0);

    // Leave the server and control connection alive so display-message returns an empty status.
    await tmux(socket, [
      "new-window",
      "-d",
      "-t",
      tmuxSession,
      "sh",
      "-c",
      "read line",
      ";",
      "kill-pane",
      "-t",
      paneId,
    ]);

    if (action === "shutdown") {
      await session.close({
        type: "shutdown",
        controlDeadline: AbortSignal.timeout(recorderShutdown.controlCloseMs),
      });

      expect((await tmux(socket, ["display-message", "-p", "#{pane_dead}"])).trim()).toBe("0");
    } else {
      await session.end();
    }

    const outcomes: RecorderMessage[] = messages.filter(
      (message: RecorderMessage): boolean => message.type === "ended" || message.type === "fault",
    );

    if (action === "shutdown") {
      expect(outcomes).toMatchObject([{ type: "fault", error: { code: "recording_unavailable" } }]);

      return;
    }

    expect(outcomes).toMatchObject([
      {
        type: "ended",
        result: {
          explicit: true,
          snapshotError: { code: "recording_unavailable" },
        },
      },
    ]);
  },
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
