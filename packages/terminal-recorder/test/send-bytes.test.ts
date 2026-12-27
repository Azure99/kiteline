import { randomUUID } from "node:crypto";
import { startWithControlOutput } from "./support/control-output.js";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { onTestFinished, expect, test } from "vitest";
import { shellWords, tmux } from "@kiteline/shared/terminal/node";
import { terminalKeys } from "@kiteline/shared/protocol";
import type { RecorderMessage, TerminalSource } from "@kiteline/shared/protocol/ipc";
import { RecordedSession } from "../src/session.js";
import { prepareTerminal, terminalDirectory, removeTerminalDirectory } from "./support/terminal.js";

async function receiver({
  bracketedPaste = false,
  applicationCursorKeys = false,
  terminalInputBytes = 65536,
}: {
  bracketedPaste?: boolean;
  applicationCursorKeys?: boolean;
  terminalInputBytes?: number;
} = {}): Promise<{
  session: RecordedSession;
  directory: string;
  ready(): Promise<void>;
  close(): Promise<void>;
}> {
  const directory = await terminalDirectory();
  const program = resolve(import.meta.dirname, "support/send-bytes-receiver.mjs");

  const options: TerminalSource = {
    type: "create",
    sessionId: "bytes",
    socket: directory + "/tmux.sock",
    workspaceId: "workspace",
    workspacePath: directory,
    shell: "/bin/bash",
    command:
      "stty raw -echo; exec " +
      shellWords([
        process.execPath,
        program,
        directory,
        JSON.stringify({ bracketedPaste, applicationCursorKeys }),
      ]),
    cols: 100,
    rows: 5,
    historyLines: 100,
  };

  onTestFinished(await prepareTerminal(options));

  const session = new RecordedSession(
    options,
    { terminalInputBytes },
    (message: RecorderMessage): boolean => {
      if (message.type === "inputReady") {
        session.input.applyInputDecision(message.requestId, "start");
      }

      return true;
    },
    () => {},
  );

  return {
    session,
    directory,
    async ready() {
      await session.start();

      await expect
        .poll(
          async () => {
            const snapshot = await session.model.observe({});

            return snapshot.screen.some((line) => line.text === "READY");
          },
          { timeout: 2000 },
        )
        .toBe(true);
    },
    async close() {
      await session.end();
      await session.close();
      await removeTerminalDirectory(directory);
    },
  };
}

// The byte receiver requires stty raw -echo; Windows console byte translation is not covered.
test.skipIf(process.platform === "win32").each([false, true])(
  "real tmux preserves text, paste and named key bytes (bracketed/application=%s)",
  async (modes) => {
    const fixture = await receiver({
      bracketedPaste: modes,
      applicationCursorKeys: modes,
    });

    const { session } = fixture;
    const arrows = modes ? "O" : "[";

    const expected = Buffer.from(
      "Enter\r" +
        (modes ? "\x1b[200~a\rb\x1b[201~" : "a\rb") +
        "\r\r\x1b\x03\t" +
        `\x1b${arrows}A\x1b${arrows}B\x1b[5~\x1b[6~`,
    );

    onTestFinished(async () => {
      await fixture.close();
    }, 30000);

    await fixture.ready();
    const before = await session.model.observe({});

    const first = await session.input.operation({
      id: randomUUID(),
      type: "session.send",
      input: { type: "text", text: "Enter", enter: true },
      ifInput: before.input,
      deadline: Date.now() + 2000,
    });

    expect(first).toEqual({
      before: { epoch: before.position.epoch, seq: before.position.seq },
      input: { epoch: before.position.epoch, inputSeq: 1 },
    });

    await session.input.operation({
      id: randomUUID(),
      type: "session.send",
      input: { type: "paste", text: "a\nb", enter: true },
      deadline: Date.now() + 2000,
    });

    for (const key of terminalKeys) {
      await session.input.operation({
        id: randomUUID(),
        type: "session.send",
        input: { type: "key", key },
        deadline: Date.now() + 2000,
      });
    }

    await expect
      .poll(() => readFile(fixture.directory + "/received"), { timeout: 2000 })
      .toEqual(expected);

    expect(await session.model.observe({})).toMatchObject({
      reason: "full",
      input: { inputSeq: 10 },
    });
  },
  10000,
);

// The byte receiver uses POSIX raw mode.
test.skipIf(process.platform === "win32")(
  "a full web input preserves arbitrary bytes and leaves tmux paste buffers untouched",
  async (): Promise<void> => {
    const terminalInputBytes = 256 * 1024;
    const fixture = await receiver({ terminalInputBytes });
    const { session } = fixture;

    onTestFinished(fixture.close, 30000);
    await fixture.ready();

    const socket = session.options.socket;
    const userCopy = "copied by the user";

    await tmux(socket, ["set-buffer", "-b", "user-copy", userCopy]);

    const everyByte = Buffer.from(Array.from({ length: 256 }, (_, byte) => byte));
    const input = Buffer.alloc(terminalInputBytes, everyByte);

    input.write("\0\n; delete-buffer -b user-copy\n%end\n");
    session.input.input("web", input);

    const position = await session.input.operation({
      id: randomUUID(),
      type: "session.send",
      input: { type: "text", text: "" },
      deadline: Date.now() + 5000,
    });

    expect(position).toMatchObject({ input: { inputSeq: 1 } });
    await tmux(socket, ["paste-buffer", "-b", "user-copy"]);

    const expected = Buffer.concat([input, Buffer.from(userCopy)]);

    await expect
      .poll(async () => (await readFile(fixture.directory + "/received")).equals(expected), {
        timeout: 5000,
      })
      .toBe(true);
  },
  15000,
);

// This fixture uses a stty raw -echo byte receiver that has not been ported to Windows.
test.skipIf(process.platform === "win32")(
  "a started resize expiry is unknown and the next real input waits for the shared queue",
  async () => {
    const fixture = await receiver();
    const { session } = fixture;

    onTestFinished(() => fixture.close(), 30000);

    const { output } = await startWithControlOutput(() => fixture.ready());

    output.pause();

    onTestFinished(() => {
      output.resume();
    });

    const operation = session.input.operation({
      id: randomUUID(),
      type: "session.resize",
      cols: 101,
      rows: 5,
      deadline: Date.now() + 50,
    });

    const expired = expect(operation).rejects.toMatchObject({
      code: "timeout",
      outcome: "unknown",
    });

    await expired;
    await expect.poll(() => output.readableLength).toBeGreaterThan(0);

    const next = session.input.operation({
      id: randomUUID(),
      type: "session.send",
      input: { type: "text", text: "AFTER" },
      deadline: Date.now() + 2000,
    });

    expect(await readFile(fixture.directory + "/received")).toHaveLength(0);
    output.resume();
    await next;

    await expect
      .poll(() => readFile(fixture.directory + "/received"), { timeout: 2000 })
      .toEqual(Buffer.from("AFTER"));
  },
  10000,
);

// This fixture uses a stty raw -echo byte receiver that has not been ported to Windows.
test.skipIf(process.platform === "win32")(
  "mixed Web and RPC inputs retain other attachments and omit detached or expired bytes",
  async () => {
    const fixture = await receiver();
    const { session } = fixture;

    onTestFinished(() => fixture.close(), 30000);

    const { output } = await startWithControlOutput(() => fixture.ready());

    output.pause();

    onTestFinished(() => {
      output.resume();
    });

    session.input.resize("reader", session.model.cols, session.model.rows);
    session.input.input("drop", Buffer.from("DROP-1"));
    session.input.input("keep", Buffer.from("a"));
    session.input.input("keep", Buffer.from("b"));
    session.input.paste("keep", "p\nq");
    session.input.paste("drop", "DROP-2");

    const retained = session.input.operation({
      id: randomUUID(),
      type: "session.send",
      input: { type: "text", text: "RPC" },
      deadline: Date.now() + 2000,
    });

    session.input.input("keep", Buffer.from("c"));

    const expires = expect(
      session.input.operation({
        id: randomUUID(),
        type: "session.send",
        input: { type: "text", text: "EXPIRED" },
        deadline: Date.now() + 50,
      }),
    ).rejects.toMatchObject({ code: "timeout", outcome: "failed" });

    session.input.input("keep", Buffer.from("d"));
    session.input.input("drop", Buffer.from("DROP-3"));
    session.input.detach("drop");
    await expires;
    output.resume();
    await retained;

    const last = await session.input.operation({
      id: randomUUID(),
      type: "session.send",
      input: { type: "text", text: "TAIL" },
      deadline: Date.now() + 2000,
    });

    expect(last).toMatchObject({ input: { inputSeq: 6 } });

    await expect
      .poll(() => readFile(fixture.directory + "/received"), { timeout: 2000 })
      .toEqual(Buffer.from("abp\rqRPCcdTAIL"));
  },
  10000,
);

// This fixture uses a stty raw -echo byte receiver that has not been ported to Windows.
test.skipIf(process.platform === "win32")(
  "a queued arrow uses the producer's new mode and the preceding ordered output position",
  async () => {
    const fixture = await receiver();
    const { session } = fixture;

    onTestFinished(fixture.close, 30000);

    await fixture.ready();
    await writeFile(fixture.directory + "/application-mode", "");

    await expect
      .poll(
        async () => {
          const snapshot = await session.model.observe({});

          return snapshot.screen.some((line) => line.text.includes("MODE_CHANGED"));
        },
        { timeout: 2000 },
      )
      .toBe(true);

    const before = session.model.position();

    const operation = session.input.operation({
      id: randomUUID(),
      type: "session.send",
      input: { type: "key", key: "Up" },
      deadline: Date.now() + 2000,
    });

    expect(await operation).toMatchObject({ before, input: { inputSeq: 1 } });

    await expect
      .poll(() => readFile(fixture.directory + "/received"), { timeout: 2000 })
      .toEqual(Buffer.from("\x1bOA"));
  },
  10000,
);

// Holding the actual control reply lets the program read the input before its caller times out.
test.skipIf(process.platform === "win32")(
  "an unconfirmed send stays charged until tmux replies and a queued timeout sends nothing",
  async (): Promise<void> => {
    const first = "FIRST";
    const second = "SECOND";
    const fixture = await receiver({ terminalInputBytes: first.length + second.length });
    const { session } = fixture;

    onTestFinished(fixture.close, 30000);

    const { output } = await startWithControlOutput(() => fixture.ready());

    output.pause();

    onTestFinished(() => {
      output.resume();
    });

    const send = (text: string, timeoutMs: number): ReturnType<typeof session.input.operation> =>
      session.input.operation({
        id: randomUUID(),
        type: "session.send",
        input: { type: "text", text },
        deadline: Date.now() + timeoutMs,
      });

    await expect(send(first, 100)).rejects.toMatchObject({ code: "timeout", outcome: "unknown" });

    const readReceivedText = (): Promise<string> =>
      readFile(fixture.directory + "/received", "utf8");

    await expect.poll(readReceivedText).toBe(first);

    const expired = expect(send(second, 100)).rejects.toMatchObject({
      code: "timeout",
      outcome: "failed",
    });

    await expect(send("!", 2000)).rejects.toMatchObject({ code: "limit_exceeded" });
    await expired;
    expect(await readReceivedText()).toBe(first);

    output.resume();
    await expect(send("AFTER", 2000)).resolves.toMatchObject({ input: { inputSeq: 2 } });
    await expect.poll(readReceivedText).toBe(first + "AFTER");
  },
  10000,
);
