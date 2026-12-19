import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { recorderStartupCheckFailed, type TerminalSource } from "@kiteline/shared/protocol/ipc";
import { writePendingTerminalConfig } from "@kiteline/shared/terminal/node";
import { Control } from "../src/control.js";
import { removeTerminalDirectory, terminalDirectory } from "./support/terminal.js";

interface ReplayChild extends EventEmitter {
  stdin: Writable;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: () => boolean;
}

interface ReplayJob {
  stdin: Writable;
  stdout: PassThrough;
  stderr: PassThrough;
  exited: Promise<{ code: number }>;
  terminate: () => void;
  stop: () => Promise<void>;
}

const processes = vi.hoisted(() => ({
  spawn: vi.fn<() => ReplayChild>(),
  spawnJob: vi.fn<() => Promise<ReplayJob>>(),
}));

vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();

  return { ...actual, spawn: processes.spawn };
});

vi.mock("@kiteline/shared/windows/job", async (original) => {
  const actual = await original<typeof import("@kiteline/shared/windows/job")>();

  return { ...actual, spawnJob: processes.spawnJob };
});

async function fixture(chunks: readonly [string, ...string[]]): Promise<Control> {
  const directory = await terminalDirectory();
  const [initial, ...replies] = chunks;
  const child = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let nextReply = 0;

  const stdin = new Writable({
    write(data: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
      const response = replies[nextReply++];

      if (response === undefined) {
        callback(new Error(`Unexpected tmux command: ${data.toString().trimEnd()}`));

        return;
      }

      stdout.write(response);
      callback();
    },
  });

  const exited = new Promise<{ code: number }>((resolve) => {
    child.once("close", () => resolve({ code: 0 }));
  });

  const terminate = (): void => {
    if (stdout.writableEnded) {
      return;
    }

    stdout.end();
    stderr.end();
    queueMicrotask(() => child.emit("close", 0, null));
  };

  const startReplay = (): void => {
    queueMicrotask(() => {
      stdout.write(initial);
    });
  };

  processes.spawn.mockImplementation(() => {
    startReplay();

    return Object.assign(child, {
      stdin,
      stdout,
      stderr,
      kill: (): boolean => {
        terminate();

        return true;
      },
    });
  });

  processes.spawnJob.mockImplementation(async () => {
    startReplay();

    return {
      stdin,
      stdout,
      stderr,
      exited,
      terminate,
      stop: async (): Promise<void> => {
        terminate();
        await exited;
      },
    };
  });

  const options: TerminalSource = {
    type: "create",
    sessionId: "protocol",
    workspaceId: "workspace",
    workspacePath: directory,
    socket: join(directory, "tmux.sock"),
    shell: "/bin/sh",
    cols: 80,
    rows: 24,
    historyLines: 100,
  };

  if (process.platform !== "win32") {
    await writePendingTerminalConfig(options);
  }

  const control = new Control(
    options,
    { output: () => {}, resize: () => {}, restore: () => {}, dead: () => {}, fault: () => {} },
    3000,
  );

  onTestFinished(async () => {
    await control.close();
    await removeTerminalDirectory(directory);
  }, 30_000);

  return control;
}

// Each replay entry is one stdout chunk, preserving reply/notification ordering on both transports.
test.each([
  {
    reply: "initial",
    chunks: [
      `%begin 1 1 0
%0 @0
%end 1 1 0
%config-error /fixture/tmux.conf:1: unknown option
`,
    ],
  },
  {
    reply: "last reply",
    chunks: [
      `%begin 1 1 0
%0 @0
%end 1 1 0
`,
      `%begin 1 2 0
flow-control
%end 1 2 0
`,
      `%begin 1 3 0

%end 1 3 0
`,
      `%begin 1 4 0
0
%end 1 4 0
%config-error /fixture/tmux.conf:1: unknown option
`,
    ],
  },
] as const)(
  "startup preserves a config error following the $reply reply in the same chunk",
  async ({ chunks }) => {
    const control = await fixture(chunks);

    await expect(control.start()).rejects.toMatchObject({
      code: recorderStartupCheckFailed,
      message: "tmux configuration failed: %config-error /fixture/tmux.conf:1: unknown option",
    });
  },
);

test.each([
  {
    startupCheckFailure: "config",
    message: "tmux configuration failed: %config-error /fixture:1: invalid option",
    chunks: [
      `%begin 1 1 0
%0 @0
%config-error /fixture:1: invalid option
%end 1 1 0
%exit
`,
    ],
  },
  {
    startupCheckFailure: "flags",
    message: "tmux control client is missing the flow-control flag",
    chunks: [
      `%begin 1 1 0
%0 @0
%end 1 1 0
`,
      `%begin 1 2 0
attached
%end 1 2 0
%exit
`,
    ],
  },
] as const)(
  "startup preserves the $startupCheckFailure check failure in a successful reply before same-chunk exit",
  async ({ chunks, message }) => {
    const control = await fixture(chunks);

    await expect(control.start()).rejects.toMatchObject({
      code: recorderStartupCheckFailed,
      message,
    });
  },
);

test.each([
  { description: "empty", reply: "" },
  { description: "unrecognized", reply: "unexpected pane state" },
  { description: "invalid exit status", reply: "1 not-a-status" },
])("startup ignores a $description pane life reply", async ({ reply }) => {
  const control = await fixture([
    `%begin 1 1 0
%0 @0
%end 1 1 0
`,
    `%begin 1 2 0
flow-control
%end 1 2 0
`,
    `%begin 1 3 0

%end 1 3 0
`,
    `%begin 1 4 0
${reply}
%end 1 4 0
`,
    `%begin 1 5 0
still usable
%end 1 5 0
`,
  ]);

  await expect(control.start()).resolves.toEqual({
    socket: expect.any(String),
    paneId: "%0",
    windowId: "@0",
  });

  await expect(control.command("display-message -p 'still usable'")).resolves.toEqual([
    "still usable",
  ]);
});

test("a literal config-error line in an ordinary successful reply is not a startup check failure", async () => {
  const control = await fixture([
    `%begin 1 1 0
%0 @0
%end 1 1 0
`,
    `%begin 1 2 0
flow-control
%end 1 2 0
`,
    `%begin 1 3 0

%end 1 3 0
`,
    `%begin 1 4 0
0
%end 1 4 0
`,
    `%begin 1 5 0
%config-error literal reply
%end 1 5 0
`,
  ]);

  await control.start();

  await expect(
    control.command("display-message -p -l '%config-error literal reply'"),
  ).resolves.toEqual(["%config-error literal reply"]);
});

test.each([
  {
    rejectedReply: "initial",
    interruption: "exit",
    chunks: [
      `%begin 1 1 0
first tmux command failed
%error 1 1 0
%exit
`,
    ],
  },
  {
    rejectedReply: "initial",
    interruption: "config",
    chunks: [
      `%begin 1 1 0
first tmux command failed
%error 1 1 0
%config-error /fixture/tmux.conf:1: unknown option
`,
    ],
  },
  {
    rejectedReply: "last reply",
    interruption: "exit",
    chunks: [
      `%begin 1 1 0
%0 @0
%end 1 1 0
`,
      `%begin 1 2 0
flow-control
%end 1 2 0
`,
      `%begin 1 3 0

%end 1 3 0
`,
      `%begin 1 4 0
first tmux command failed
%error 1 4 0
%exit
`,
    ],
  },
  {
    rejectedReply: "last reply",
    interruption: "config",
    chunks: [
      `%begin 1 1 0
%0 @0
%end 1 1 0
`,
      `%begin 1 2 0
flow-control
%end 1 2 0
`,
      `%begin 1 3 0

%end 1 3 0
`,
      `%begin 1 4 0
first tmux command failed
%error 1 4 0
%config-error /fixture/tmux.conf:1: unknown option
`,
    ],
  },
] as const)(
  "startup preserves the $rejectedReply command failure before a same-chunk $interruption notification",
  async ({ chunks }) => {
    const control = await fixture(chunks);

    await expect(control.start()).rejects.toMatchObject({
      code: "command_failed",
      message: "first tmux command failed",
    });
  },
);

test("a command failure after startup leaves the control connection usable", async () => {
  const control = await fixture([
    `%begin 1 1 0
%0 @0
%end 1 1 0
`,
    `%begin 1 2 0
flow-control
%end 1 2 0
`,
    `%begin 1 3 0

%end 1 3 0
`,
    `%begin 1 4 0
0
%end 1 4 0
`,
    `%begin 1 5 0
first tmux command failed
%error 1 5 0
`,
    `%begin 1 6 0
flow-control
%end 1 6 0
`,
  ]);

  await control.start();

  await expect(control.command("display-message -p FAIL")).rejects.toMatchObject({
    code: "command_failed",
    message: "first tmux command failed",
  });

  await expect(control.command("display-message -p '#{client_flags}'")).resolves.toEqual([
    "flow-control",
  ]);
});
