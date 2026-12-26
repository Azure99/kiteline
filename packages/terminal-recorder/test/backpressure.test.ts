import { startWithControlOutput } from "./support/control-output.js";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { onTestFinished, expect, test } from "vitest";
import headless from "@xterm/headless";
import { limits } from "@kiteline/shared/protocol";
import { terminalOutputCost, type RecorderMessage } from "@kiteline/shared/protocol/ipc";
import { tmux } from "@kiteline/shared/terminal/node";
import { terminalOutstandingBytes } from "../src/attachment.js";
import { RecordedSession } from "../src/session.js";
import { Control } from "../src/control.js";
import {
  terminalDirectory,
  removeTerminalDirectory,
  terminalShell,
  prepareTerminal,
  terminalCommand,
} from "./support/terminal.js";

type QueryResult<T> = { value: T } | { error: string };

interface DisplayOutput {
  credit: number;
  receivedBytes: number;
  lastReceivedAt: number | null;
  data: string;
  dataAtEnd: string | undefined;
  frames: RecorderMessage[];
}

async function queryFailureState<T>(
  query: (signal: AbortSignal) => Promise<T>,
): Promise<QueryResult<T>> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      query(controller.signal).then((value) => ({ value })),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new Error("Backpressure diagnostic query exceeded 1000 ms");

          controller.abort(error);
          reject(error);
        }, 1000);
      }),
    ]);
  } catch (error) {
    return { error: String(error) };
  } finally {
    clearTimeout(timer);
  }
}

async function paneFailureState(
  socket: string,
  marker: string,
): Promise<{
  marker: QueryResult<{ marker: string; present: boolean }>;
  life: QueryResult<string>;
}> {
  const [markerState, life] = await Promise.all([
    queryFailureState(async (signal) => ({
      marker,
      present: (
        await tmux(socket, ["capture-pane", "-p", "-S", "-"], { deadline: signal })
      ).includes(marker),
    })),
    queryFailureState((signal) =>
      tmux(socket, ["display-message", "-p", "#{pane_dead} #{pane_dead_status}"], {
        deadline: signal,
      }),
    ),
  ]);

  return { marker: markerState, life };
}

test("a stalled display recovers in place even after the producer exits, without blocking another display", async (): Promise<void> => {
  const directory = await terminalDirectory();
  const socket = join(directory, "tmux.sock");
  const producer = resolve(import.meta.dirname, "support/backpressure-producer.mjs");

  // A round fits below the pending display limit. Stall across enough rounds to exceed both windows.
  const linesPerRound: number = 100;
  const charactersPerLine: number = 4094;
  const bytesBeforeRedraw: number = terminalOutstandingBytes + limits.terminalDisplayBytes;

  const stalledRounds: number = Math.ceil(bytesBeforeRedraw / (linesPerRound * charactersPerLine));

  const scenario = {
    rounds: 1 + stalledRounds,
    linesPerRound,
    charactersPerLine,
    yieldEveryLines: 8,
  };

  const outputs = new Map<string, DisplayOutput>(
    ["slow", "fast"].map((id) => [
      id,
      {
        credit: 0,
        receivedBytes: 0,
        lastReceivedAt: null,
        data: "",
        dataAtEnd: undefined,
        frames: [],
      },
    ]),
  );

  let stopped = false;
  let currentRound = 0;
  const faults: RecorderMessage[] = [];
  let faultCount = 0;

  const options = {
    type: "create" as const,
    sessionId: "backpressure",
    socket,
    workspaceId: "workspace",
    workspacePath: directory,
    shell: terminalShell,
    command: terminalCommand([process.execPath, producer, directory, JSON.stringify(scenario)]),
    cols: 80,
    rows: 24,
    historyLines: 100,
  };

  const stopServer = await prepareTerminal(options);

  const session = new RecordedSession(
    options,
    { terminalInputBytes: 65536 },
    (message) => {
      if (message.type === "fault") {
        faultCount++;
        if (faults.length < 16) {
          faults.push(message);
        }
      }

      if (message.type !== "bytes" && message.type !== "frame") {
        return true;
      }

      const output = outputs.get(message.attachmentId)!;

      if (message.type === "bytes") {
        const bytes = Buffer.from(message.dataBase64, "base64");

        output.data += bytes.toString();
        output.receivedBytes += bytes.length;
        output.lastReceivedAt = Date.now();
        output.credit += terminalOutputCost(bytes.length);
      } else {
        output.frames.push(message);
        if (message.frame.type === "ended") {
          output.dataAtEnd = output.data;
        }

        if (message.frame.type !== "error" && message.frame.type !== "input.error") {
          output.credit += terminalOutputCost(Buffer.byteLength(JSON.stringify(message.frame)));
        }
      }

      if (message.attachmentId !== "slow" || !stopped) {
        queueMicrotask(() => session.consumed(message.attachmentId, output.credit));
      }

      return true;
    },
    () => {},
  );

  const slow = outputs.get("slow")!;
  const fast = outputs.get("fast")!;

  onTestFinished(async ({ task }) => {
    try {
      if (task.result?.state !== "fail") {
        return;
      }

      const observed = {
        round: currentRound,
        displays: [...outputs].map(([id, output]) => ({
          id,
          receivedBytes: output.receivedBytes,
          lastReceivedAt: output.lastReceivedAt,
          errors: output.frames.filter(
            (message) =>
              message.type === "frame" && ["error", "input.error"].includes(message.frame.type),
          ),
        })),
        faults,
        faultCount,
        slowAcknowledgementsStopped: stopped,
        pane: await paneFailureState(socket, "ROUND_" + currentRound),
      };

      throw new Error("Backpressure failure state: " + JSON.stringify(observed), {
        cause: task.result?.errors?.[0],
      });
    } finally {
      try {
        await session.close();
        await tmux(socket, ["kill-server"]);
      } finally {
        await stopServer();
        await removeTerminalDirectory(directory);
      }
    }
  }, 35000);

  await session.start();

  // Both displays must start after the shell has finished setting its window title.
  await expect
    .poll(
      async (): Promise<string | undefined> => (await session.model.observe({})).screen.at(0)?.text,
      { timeout: 5000 },
    )
    .toBe("READY");

  await session.attach("slow", "retained");
  await session.attach("fast", "retained");
  // One round exceeds the ACK window but fits the per-display backlog budget.
  stopped = true;
  await writeFile(join(directory, "go-0"), "");
  await expect.poll(() => fast.data.includes("ROUND_0"), { timeout: 10000 }).toBe(true);
  expect(slow.data.includes("ROUND_0")).toBe(false);
  session.input.input("slow", Buffer.from("text\x03"));
  session.input.paste("fast", "paste");
  await expect.poll(() => readFile(join(directory, "input"), "utf8")).toBe("text\x03paste");
  stopped = false;
  session.consumed("slow", slow.credit);
  await expect.poll(() => slow.data, { timeout: 10000 }).toBe(fast.data);

  expect(
    slow.frames.some((message) => message.type === "frame" && message.frame.type === "error"),
  ).toBe(false);

  // The remaining rounds exceed the backlog budget. Keep withholding credit through exit.
  stopped = true;
  for (let round = 1; round < scenario.rounds; round++) {
    currentRound = round;
    await writeFile(join(directory, "go-" + round), "");
    await expect.poll(() => fast.data.includes("ROUND_" + round), { timeout: 10000 }).toBe(true);
  }

  expect(session.acceptsInput("slow")).toBe(true);
  session.input.input("slow", Buffer.from("DONE"));
  await expect.poll(() => fast.dataAtEnd, { timeout: 5000 }).toContain("FINAL_TAIL_23");
  expect(slow.dataAtEnd).toBeUndefined();
  expect(slow.data).not.toContain("FINAL_TAIL_23");
  stopped = false;
  session.consumed("slow", slow.credit);

  for (const output of [fast, slow]) {
    await expect
      .poll(
        () =>
          output.frames.some(
            (message) => message.type === "frame" && message.frame.type === "ended",
          ),
        // tmux checks life subscriptions once per second.
        { timeout: 5000 },
      )
      .toBe(true);

    expect(
      output.frames.filter(
        (message) =>
          message.type === "frame" && ["error", "input.error"].includes(message.frame.type),
      ),
    ).toEqual([]);

    expect(output.frames.at(-1)).toMatchObject({ frame: { type: "ended", exitCode: 23 } });
    // All remaining output must precede ended.
    expect(output.dataAtEnd).toBe(output.data);
    const viewer = new headless.Terminal({ cols: 80, rows: 24, scrollback: 100 });

    try {
      await new Promise<void>((resolve) => viewer.write(output.dataAtEnd!, resolve));
      const buffer = viewer.buffer.active;

      const visible = Array.from({ length: viewer.rows }, (_, row) =>
        buffer.getLine(buffer.baseY + row)!.translateToString(true),
      );

      expect(visible.filter((line) => line !== "").at(-1)).toBe("FINAL_TAIL_23");
    } finally {
      viewer.dispose();
    }
  }

  expect(fast.data.match(/x/g)).toHaveLength(
    scenario.charactersPerLine * scenario.linesPerRound * scenario.rounds,
  );

  expect(slow.receivedBytes).toBeLessThan(fast.receivedBytes);

  expect(
    slow.frames.filter((message) => message.type === "frame" && message.frame.type === "ready"),
  ).toHaveLength(2);

  expect(await readFile(join(directory, "input"), "utf8")).toBe("text\x03pasteDONE");
}, 30000);

test("a stopped control reader holds the producer while another control client keeps draining", async () => {
  const directory = await terminalDirectory();
  const socket = join(directory, "tmux.sock");
  const totalBytes = 8 * 1024 * 1024;
  const outputByte = "x".charCodeAt(0);
  const producerStallObservationMs = 500;

  const options = {
    type: "create" as const,
    sessionId: "control-backpressure",
    workspaceId: "workspace",
    workspacePath: directory,
    socket,
    shell: terminalShell,
    command: terminalCommand([
      process.execPath,
      resolve(import.meta.dirname, "support/control-backpressure-producer.ts"),
      directory,
      String(totalBytes),
    ]),
    cols: 80,
    rows: 24,
    historyLines: 100,
  };

  const faults: Error[] = [];
  const received = { slow: 0, fast: 0 };
  const lastReceivedAt: Record<keyof typeof received, number | null> = { slow: null, fast: null };
  let pauseCount = 0;
  let stage = "starting control readers";

  const events = (name: keyof typeof received) => ({
    output: (data: Buffer) => {
      lastReceivedAt[name] = Date.now();
      for (const byte of data) {
        if (byte === outputByte) {
          received[name]++;
        }
      }
    },
    resize: () => {},
    report: () => {},
    dead: () => {},
    fault: (error: Error) => {
      if (faults.length < 16) {
        faults.push(error);
      }
    },
  });

  const stopServer = await prepareTerminal(options);
  const slow = new Control(options, events("slow"), 5000);
  let fast: Control | undefined = undefined;

  onTestFinished(async ({ task }) => {
    try {
      if (task.result?.state !== "fail") {
        return;
      }

      const observed = {
        stage,
        received,
        lastReceivedAt,
        faults: faults.map((error) => ({ message: error.message, stack: error.stack })),
        pauseCount,
        pane: await paneFailureState(socket, "x"),
        progress: await queryFailureState((signal) =>
          readFile(join(directory, "progress"), { encoding: "utf8", signal }),
        ),
        done: await queryFailureState((signal) =>
          readFile(join(directory, "done"), { encoding: "utf8", signal }),
        ),
      };

      throw new Error("Backpressure failure state: " + JSON.stringify(observed), {
        cause: task.result?.errors?.[0],
      });
    } finally {
      try {
        await Promise.all([slow.close(), fast?.close()]);
        await tmux(socket, ["kill-server"]);
      } finally {
        await stopServer();
        await removeTerminalDirectory(directory);
      }
    }
  }, 35000);

  const { result: identity, output } = await startWithControlOutput(() => slow.start());

  fast = new Control({ ...options, type: "recover", ...identity }, events("fast"), 5000);
  await fast.start();
  await fast.capture(0, () => {});

  const flags = (
    await tmux(socket, ["list-clients", "-F", "#{client_control_mode} #{client_flags}"])
  )
    .trim()
    .split("\n");

  expect(flags).toHaveLength(2);
  for (const flag of flags) {
    expect(flag).toMatch(/^1 .*flow-control/);
  }

  stage = "observing a stalled producer";
  output.pause();
  pauseCount++;
  await writeFile(join(directory, "go"), "");

  const progress = async () => {
    const updates = await readFile(join(directory, "progress"), "utf8");
    // Read only complete appended lines while the producer publishes its next update.
    const completedUpdates = updates.slice(0, updates.lastIndexOf("\n"));

    return Number(completedUpdates.slice(completedUpdates.lastIndexOf("\n") + 1));
  };

  await expect.poll(() => received.fast).toBeGreaterThan(0);
  let heldBytes = await progress();
  let lastProgressAt = Date.now();

  await expect
    .poll(
      async () => {
        const writtenBytes = await progress();

        if (writtenBytes !== heldBytes) {
          heldBytes = writtenBytes;
          lastProgressAt = Date.now();
        }

        return Date.now() - lastProgressAt;
      },
      { timeout: 5000 },
    )
    .toBeGreaterThanOrEqual(producerStallObservationMs);

  expect(heldBytes).toBeGreaterThan(0);
  expect(heldBytes).toBeLessThan(totalBytes);
  expect(received.fast).toBeLessThan(totalBytes);
  stage = "draining both control readers";
  output.resume();

  await expect
    .poll(() => readFile(join(directory, "done"), "utf8"), { timeout: 10000 })
    .toBe(String(totalBytes));

  await expect
    .poll(() => received, { timeout: 10000 })
    .toEqual({ slow: totalBytes, fast: totalBytes });

  expect(faults).toEqual([]);
}, 30000);
