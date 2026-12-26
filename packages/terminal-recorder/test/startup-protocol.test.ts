import * as terminalNode from "@kiteline/shared/terminal/node";
import { EventEmitter } from "node:events";
import { rm, writeFile } from "node:fs/promises";
import { PassThrough, Writable } from "node:stream";
import { dirname, join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, onTestFinished, test, vi } from "vitest";
import { AppError, limits } from "@kiteline/shared/protocol";
import {
  recorderStartupCheckFailed,
  type RecorderMessage,
  type TerminalSource,
} from "@kiteline/shared/protocol/ipc";
import { sessionFiles } from "@kiteline/shared/terminal/node";
import { Control } from "../src/control.js";
import { RecordedSession } from "../src/session.js";
import { prepareTerminal, removeTerminalDirectory, terminalDirectory } from "./support/terminal.js";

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

interface ReplayConnection {
  stdin: Writable;
  stdout: PassThrough;
  close: () => void;
}

type ReplayReply = string | ((connection: ReplayConnection) => void);

type Transcript = readonly [initial: string, ...replies: ReplayReply[]];

interface Replay {
  options: TerminalSource;
  stdout: PassThrough;
}

async function prepareReplay(chunks: Transcript): Promise<Replay> {
  const directory = await terminalDirectory();

  onTestFinished((): Promise<void> => removeTerminalDirectory(directory), 30_000);
  const [initial, ...replies] = chunks;
  const child = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let nextReply = 0;

  const stdin = new Writable({
    write(data: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
      if (data.toString().startsWith("set-option -p -t ")) {
        stdout.write("%begin 1 5 0\n%end 1 5 0\n");
        callback();

        return;
      }

      const response = replies[nextReply++];

      if (response === undefined) {
        callback(new Error(`Unexpected tmux command: ${data.toString().trimEnd()}`));

        return;
      }

      if (typeof response === "string") {
        stdout.write(response);
      } else {
        response({ stdin, stdout, close: terminate });
      }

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
    onTestFinished(await prepareTerminal(options));
  }

  await writeFile(sessionFiles(directory).launchAllowed, "");

  return { options, stdout };
}

async function fixture(chunks: Transcript): Promise<Control> {
  const { options }: Replay = await prepareReplay(chunks);

  const control: Control = new Control(
    options,
    { output: () => {}, resize: () => {}, report: () => {}, dead: () => {}, fault: () => {} },
    3000,
  );

  onTestFinished((): Promise<void> => control.close(), 30_000);

  return control;
}

const identityAndFlags: Transcript = [
  "%begin 1 1 0\n%0 @0\n%end 1 1 0\n",
  "%begin 1 2 0\nflow-control\n%end 1 2 0\n",
];

const subscribed: string = "%begin 1 3 0\n%end 1 3 0\n";
const startupChecks: Transcript = [...identityAndFlags, subscribed];
const exitCode: number = 17;
const deadPane: string = process.platform === "win32" ? "1" : `1 ${exitCode}`;
const deathNotification: string = `%subscription-changed life $0 @0 0 %0 : ${deadPane}\n`;
const lastOutput: string = "%output %0 LAST\n";
const deadReply: string = `%begin 1 4 0\n${deadPane}\n%end 1 4 0\n`;
const runningPane: string = process.platform === "win32" ? "0" : "0 ";
const runningReply: string = `%begin 1 4 0\n${runningPane}\n%end 1 4 0\n`;

interface SessionReplay {
  session: RecordedSession;
  stdout: PassThrough;
  outcomes: RecorderMessage[];
}

async function prepareSession(chunks: Transcript): Promise<SessionReplay> {
  const { options, stdout }: Replay = await prepareReplay(chunks);
  const outcomes: RecorderMessage[] = [];

  const session: RecordedSession = new RecordedSession(
    options,
    { terminalInputBytes: limits.dataChunkBytes },
    (message: RecorderMessage): boolean => {
      if (message.type === "ended" || message.type === "fault") {
        outcomes.push(message);
      }

      return true;
    },
    () => {},
  );

  return { session, stdout, outcomes };
}

test("losing control while the launcher checks the directory reports a recording fault", async () => {
  const { session, outcomes } = await prepareSession([
    ...startupChecks,
    ({ stdout }: ReplayConnection) => {
      stdout.write(runningReply);

      setImmediate(() => {
        stdout.write("%exit\n");
        void writeFile(allowed, "");
      });
    },
  ]);

  const allowed = sessionFiles(dirname(session.options.socket)).launchAllowed;

  await rm(allowed);

  try {
    await expect(session.start()).resolves.toMatchObject({ paneId: "%0" });
    expect(outcomes).toMatchObject([{ type: "fault", error: { code: "recording_unavailable" } }]);
  } finally {
    await session.close();
  }
});

test.each([
  {
    scenario: "query reply and disconnect in one read",
    reply: `${lastOutput}${deadReply}%exit\n`,
  },
  {
    scenario: "disconnect after startup while the last output is still queued",
    reply: `${lastOutput}${deadReply}`,
    afterStart: "%exit\n",
  },
  {
    scenario: "subscription notification and disconnect without the query reply",
    reply: `${lastOutput}${deathNotification}%exit server exited unexpectedly\n`,
  },
  {
    scenario: "stream closure after the notification",
    reply({ stdout, close }: ReplayConnection): void {
      stdout.write(`${lastOutput}${deathNotification}`);
      close();
    },
  },
  {
    scenario: "broken query pipe before the last output and notification can be read",
    reply({ stdin, stdout }: ReplayConnection): void {
      stdin.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));

      setImmediate((): void => {
        stdout.write(`${lastOutput}${deathNotification}%exit\n`);
      });
    },
  },
  {
    scenario: "broken query pipe after the notification",
    reply({ stdin, stdout, close }: ReplayConnection): void {
      stdout.write(`${lastOutput}${deathNotification}`);
      stdin.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      setImmediate(close);
    },
  },
  {
    scenario: "another write error before the last output and notification",
    reply({ stdin, stdout }: ReplayConnection): void {
      stdin.destroy(Object.assign(new Error("write EIO"), { code: "EIO" }));

      setImmediate((): void => {
        stdout.write(`${lastOutput}${deathNotification}%exit\n`);
      });
    },
  },
])(
  "creation delivers one natural exit with the last screen: $scenario",
  async ({ reply, afterStart }: { reply: ReplayReply; afterStart?: string }): Promise<void> => {
    const { session, outcomes }: SessionReplay = await prepareSession([
      ...startupChecks,
      reply,
      ...(afterStart ? [({ stdout }: ReplayConnection) => stdout.write(afterStart)] : []),
    ]);

    if (process.platform === "win32") {
      const status: Buffer = Buffer.alloc(Uint32Array.BYTES_PER_ELEMENT);

      status.writeUInt32LE(exitCode);
      await writeFile(sessionFiles(dirname(session.options.socket)).paneExit, status);
    }

    const lastScreen = [
      "%begin 1 5 0",
      "screen 80 24 4 0 0 0 0",
      "input 0",
      "activity 0 0",
      "region 0 23 0",
      "saved 0 0 0 1",
      "saved-style ",
      "style ",
      "S-LAST",
      ...Array<string>(23).fill("S-"),
      "%end 1 5 0",
      "%exit",
    ];

    const retained = vi.spyOn(terminalNode, "tmux").mockResolvedValue(lastScreen.join("\n"));

    try {
      const starting = session.start();

      await expect(starting).resolves.toMatchObject({ paneId: "%0", windowId: "@0" });

      expect(retained).toHaveBeenCalledExactlyOnceWith(
        session.options.socket,
        expect.arrayContaining(["capture-pane", "-t", "%0"]),
        expect.objectContaining({ mode: "control" }),
      );
    } finally {
      retained.mockRestore();
      await session.close();
    }

    expect(outcomes).toMatchObject([
      {
        type: "ended",
        result: {
          explicit: false,
          exitCode,
          snapshot: {
            input: { inputSeq: 0 },
            screen: expect.arrayContaining([expect.objectContaining({ text: "LAST" })]),
          },
        },
      },
    ]);
  },
);

test("a subscription reply and confirmed exit in one read suffice before the query", async (): Promise<void> => {
  const control: Control = await fixture([
    ...identityAndFlags,
    `${subscribed}${deathNotification}%exit\n`,
  ]);

  await expect(control.start()).resolves.toMatchObject({ paneId: "%0", windowId: "@0" });
});

test("a notification before the subscription is confirmed cannot establish an exit", async (): Promise<void> => {
  const control: Control = await fixture([
    ...identityAndFlags,
    `${deathNotification}${subscribed}%exit\n`,
  ]);

  await expect(control.start()).rejects.toThrow("Terminal recording interrupted: %exit");
});

test.each([
  { scenario: "one read", reply: `${lastOutput}${runningReply}%exit\n` },
  {
    scenario: "adjacent reads",
    reply({ stdout }: ReplayConnection): void {
      stdout.write(`${lastOutput}${runningReply}`);
      stdout.write("%exit\n");
    },
  },
  {
    scenario: "a write error after the disconnect while startup is settling",
    reply({ stdin, stdout }: ReplayConnection): void {
      stdout.write(`${lastOutput}${runningReply}%exit\n`);
      stdin.emit("error", new Error("write EPIPE"));
    },
  },
  {
    scenario: "the last reply split just before its terminating newline",
    reply({ stdout }: ReplayConnection): void {
      stdout.write(`${lastOutput}${runningReply.trimEnd()}`);

      setImmediate((): void => {
        stdout.write("\n%exit\n");
      });
    },
  },
  {
    scenario: "disconnect in the next turn after startup",
    reply: `${lastOutput}${runningReply}`,
    afterStart: "%exit\n",
  },
])(
  "a complete reply for a running pane confirms creation before one fault: $scenario",
  async ({ reply, afterStart }: { reply: ReplayReply; afterStart?: string }): Promise<void> => {
    const { session, stdout, outcomes }: SessionReplay = await prepareSession([
      ...startupChecks,
      reply,
    ]);

    try {
      await expect(session.start()).resolves.toMatchObject({ paneId: "%0", windowId: "@0" });
      if (afterStart) {
        await nextTurn();
        stdout.write(afterStart);
      }
    } finally {
      await session.close();
    }

    expect(outcomes).toMatchObject([
      {
        type: "fault",
        error: { code: "recording_unavailable", message: "Terminal recording interrupted: %exit" },
      },
    ]);
  },
);

test.each([
  { scenario: "different pane", reply: `%subscription-changed life $0 @0 0 %1 : ${deadPane}\n` },
  { scenario: "live notification", reply: "%subscription-changed life $0 @0 0 %0 : 0\n" },
])(
  "creation rejects a disconnect with no confirmed exit: $scenario",
  async ({ reply }: { reply: string }): Promise<void> => {
    const control: Control = await fixture([...startupChecks, `${lastOutput}${reply}%exit\n`]);

    await expect(control.start()).rejects.toThrow("Terminal recording interrupted: %exit");
  },
);

test("an incomplete final reply cannot confirm creation on stream closure", async (): Promise<void> => {
  const control: Control = await fixture([
    ...startupChecks,
    ({ stdout, close }: ReplayConnection): void => {
      stdout.write(`${lastOutput}${deadReply.trimEnd()}`);
      close();
    },
  ]);

  await expect(control.start()).rejects.toThrow("tmux control connection closed");
});

test("a late live reply confirms creation and the first write error explains the fault", async (): Promise<void> => {
  const { session, outcomes }: SessionReplay = await prepareSession([
    ...startupChecks,
    ({ stdin, stdout }: ReplayConnection): void => {
      stdin.emit("error", new Error("write EIO"));
      stdin.emit("error", new Error("write EPIPE"));

      setImmediate((): void => {
        stdout.write(runningReply);
      });
    },
  ]);

  try {
    await expect(session.start()).resolves.toMatchObject({ paneId: "%0", windowId: "@0" });
  } finally {
    await session.close();
  }

  expect(outcomes).toMatchObject([
    { type: "fault", error: { code: "recording_unavailable", message: "write EIO" } },
  ]);
});

test("stream closure without a reply reports the first write error", async (): Promise<void> => {
  const control: Control = await fixture([
    ...startupChecks,
    ({ stdin, close }: ReplayConnection): void => {
      stdin.emit("error", new Error("write EIO"));
      stdin.emit("error", new Error("write EPIPE"));
      close();
    },
  ]);

  await expect(control.start()).rejects.toThrow("write EIO");
});

test("an unanswered command still times out after a write error", async (): Promise<void> => {
  const control: Control = await fixture([
    ...startupChecks,
    ({ stdin }: ReplayConnection): void => {
      stdin.emit("error", new Error("write EIO"));
    },
  ]);

  await expect(control.start()).rejects.toMatchObject({
    code: "timeout",
    message: expect.stringContaining("write EIO"),
  });
});

test("a write error after a death notification still allows a command rejection to arrive", async (): Promise<void> => {
  const control: Control = await fixture([
    ...startupChecks,
    ({ stdin, stdout }: ReplayConnection): void => {
      stdout.write(deathNotification);
      stdin.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));

      setImmediate((): void => {
        stdout.write("%begin 1 4 0\nrejected\n%error 1 4 0\n");
      });
    },
  ]);

  await expect(control.start()).rejects.toMatchObject({
    code: "command_failed",
    message: "rejected; write EPIPE",
  });
});

test("a death notification cannot override a rejected query", async (): Promise<void> => {
  const control: Control = await fixture([
    ...startupChecks,
    `${deathNotification}%begin 1 4 0\nrejected\n%error 1 4 0\n%exit\n`,
  ]);

  await expect(control.start()).rejects.toMatchObject({
    code: "command_failed",
    message: "rejected",
  });
});

test("a death notification cannot override the query deadline", async (): Promise<void> => {
  const control: Control = await fixture([...startupChecks, deathNotification]);

  await expect(control.start()).rejects.toMatchObject({ code: "timeout" });
});

test("a death notification cannot override creation cancellation", async (): Promise<void> => {
  const control: Control = await fixture([
    ...startupChecks,
    ({ stdout }: ReplayConnection): void => {
      stdout.write(deathNotification);
      control.dispose(new AppError("cancelled", "Terminal creation interrupted"));
    },
  ]);

  await expect(control.start()).rejects.toMatchObject({ code: "cancelled" });
});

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
