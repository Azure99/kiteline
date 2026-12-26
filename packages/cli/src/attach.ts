import { write } from "node:fs";
import { writeFile } from "node:fs/promises";
import { AppError, asError, limits, record, type HereWorkspace } from "@kiteline/shared/protocol";
import { ApiError, versionedPath } from "@kiteline/shared/protocol/client";
import { heartbeat, sendFrame } from "@kiteline/shared/protocol/ws";
import type { TtyInput } from "@kiteline/shared/protocol/ipc";
import { connectServerSocket } from "@kiteline/shared/node/network";
import { target, type Credentials } from "./config.js";
import { client, remote } from "./client.js";
import { commandVerification, reportFailure, type AttachPlan } from "@kiteline/shared/node/cli";
import { terminalReset } from "./terminal-reset.js";

async function output(fd: number, data: Buffer) {
  for (let offset = 0; offset < data.length; ) {
    offset += await new Promise<number>((resolve, reject) => {
      write(fd, data, offset, data.length - offset, null, (error, bytes) => {
        if (error) {
          reject(error);
        } else if (!bytes) {
          reject(new Error("Terminal output made no progress"));
        } else {
          resolve(bytes);
        }
      });
    });
  }
}

function dimensions() {
  return { cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 };
}

export async function attach(
  plan: AttachPlan,
  api: ReturnType<typeof client>,
  credentials: Credentials,
): Promise<void> {
  const selected = await target(plan.target);

  try {
    const { error } = await attachSelected(api, credentials, selected);

    if (error) {
      return finishAttachment(attachmentFailure(error));
    }

    return finishAttachment({ code: 0 });
  } catch (error) {
    return reportFailure(error, { ...commandVerification("remote", plan, selected) });
  }
}

const terminalCleanupMs = 1000;

interface AttachmentResult {
  code: number;
  diagnostic?: string;
  screen?: string;
}

export function attachmentFailure(error: unknown): AttachmentResult {
  const failure = error instanceof ApiError ? error : asError(error);

  return {
    code: error instanceof ApiError ? 1 : 2,
    diagnostic: `failed [${failure.code}] ${failure.message}`,
  };
}

export async function finishAttachment(result: AttachmentResult): Promise<void> {
  const deadline = setTimeout(() => process.kill(process.pid, "SIGINT"), terminalCleanupMs);

  try {
    if (result.screen) {
      await output(1, Buffer.from(result.screen + "\r\n"));
    }

    if (result.diagnostic) {
      await output(2, Buffer.from(result.diagnostic + "\r\n"));
    }

    if (process.platform === "win32") {
      // Even native exit cleanup can block behind a stopped ConPTY host.
      const status = Buffer.allocUnsafe(4);

      status.writeUInt32LE(result.code);
      await writeFile(process.env.KITELINE_ATTACH_RESULT!, status, { flag: "wx" });
      process.kill(process.pid, "SIGINT");

      return;
    }

    process.exitCode = result.code;
    clearTimeout(deadline);
  } catch {
    // A partially written Windows result must not count as a completed attachment.
  }
}

export async function attachSelected(
  api: ReturnType<typeof client>,
  credentials: Credentials,
  {
    deviceId,
    workspaceId,
    sessionId,
  }: { deviceId: string; workspaceId: string; sessionId: string },
  here?: { selection: HereWorkspace; onDisplay(): void },
): Promise<{ error?: unknown }> {
  const ready = await remote(
    api.openChannel(deviceId, "terminal.attach", {
      mode: "tty",
      here: here?.selection,
      workspaceId,
      sessionId,
      ...dimensions(),
      term: process.env.TERM || "xterm-256color",
    }),
  );

  const url = new URL(
    versionedPath(`/api/channels/${encodeURIComponent(ready.channelId)}/terminal`),
    credentials.server,
  );

  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

  const socket = connectServerSocket(url, {
    headers: { origin: credentials.server, authorization: `Bearer ${credentials.token}` },
    maxPayload: limits.controlMessageBytes,
    handshakeTimeout: limits.interactionTimeout,
  });

  return new Promise<{ error?: unknown }>((resolve) => {
    let queue = Promise.resolve();
    let consumed = 0;
    let finishing = false;
    let raw = false;

    function finish(error?: unknown) {
      if (finishing) {
        return;
      }

      finishing = true;
      socket.terminate();
      // Default SIGINT restores POSIX termios even when fs.write or TCSADRAIN is blocked.
      const deadline = setTimeout(() => process.kill(process.pid, "SIGINT"), terminalCleanupMs);

      void (async () => {
        try {
          await queue;
        } catch (failure) {
          error = failure;
        }

        try {
          if (error && raw) {
            await output(1, terminalReset);
          }

          if (process.platform !== "win32") {
            if (raw) {
              process.stdin.setRawMode(false);
            }

            process.stdin.pause();
          }

          process.stdin.off("data", input);
          process.stdin.off("error", failed);
          process.stdin.off("end", inputClosed);
          process.stdout.off("resize", resize);
          process.off("SIGTERM", interrupted);
          clearTimeout(deadline);
          resolve({ error });
        } catch {
          // Leave the deadline active if output or native terminal restoration failed.
        }
      })();
    }

    function send(data: Buffer | TtyInput) {
      if (finishing) {
        return;
      }

      try {
        sendFrame(socket, Buffer.isBuffer(data) ? data : JSON.stringify(data));
      } catch (error) {
        finish(new ApiError("io_error", asError(error).message));
      }
    }

    function input(data: Buffer) {
      for (let offset = 0; offset < data.length; offset += limits.dataChunkBytes) {
        send(data.subarray(offset, offset + limits.dataChunkBytes));
      }
    }

    function resize() {
      send({ type: "resize", ...dimensions() });
    }

    function failed(error: Error) {
      finish(error);
    }

    function inputClosed() {
      finish(new AppError("io_error", "Local terminal input closed"));
    }

    function interrupted() {
      finish(new AppError("cancelled", "Attach interrupted"));
    }

    socket.on("message", (data, binary) => {
      if (finishing) {
        return;
      }

      try {
        if (binary) {
          const bytes = Buffer.from(data as Buffer);

          queue = queue.then(async () => {
            await output(1, bytes);
            if (consumed === 0) {
              here?.onDisplay();
            }

            consumed += bytes.length;
            send({ type: "consumed", bytes: consumed });
          });

          void queue.catch(failed);

          return;
        }

        const message = record(JSON.parse(data.toString()));

        if (message.type === "ended") {
          finish(
            message.exitCode === 0
              ? undefined
              : new ApiError("command_failed", `Terminal client exited ${message.exitCode}`),
          );
        } else if (message.type === "error") {
          finish(new ApiError(String(message.code), String(message.message)));
        } else {
          throw new ApiError("invalid_argument", "Unexpected terminal frame");
        }
      } catch (error) {
        finish(error);
      }
    });

    socket.on("error", (error) => finish(new ApiError("io_error", error.message)));
    socket.on("close", () => finish(new ApiError("offline", "Terminal connection closed")));
    process.stdin.on("error", failed);
    process.stdin.on("end", inputClosed);
    process.on("SIGTERM", interrupted);

    socket.once("open", () => {
      heartbeat(socket);
      try {
        process.stdin.setRawMode(true);
        raw = true;
        process.stdin.on("data", input);
        process.stdin.resume();
        process.stdout.on("resize", resize);
      } catch (error) {
        finish(error);
      }
    });
  });
}
