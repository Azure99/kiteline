import { createWriteStream } from "node:fs";
import type { Writable } from "node:stream";
import { asError, errorReply, AppError, OperationError, limits } from "@kiteline/shared/protocol";
import {
  recorderStartupCheckFailed,
  type RecorderConfig,
  type RecorderMessage,
  type RecorderRequest,
  type TerminalIdentity,
} from "@kiteline/shared/protocol/ipc";
import { JsonWriter, readLines } from "@kiteline/shared/protocol/stdio";
import { RecordedSession, type SessionCloseReason } from "./session.js";
import { RecorderShutdown } from "./shutdown.js";

// A full batch of waits can settle alongside a full batch of immediate snapshots.
const observationReplyBytes = 2 * limits.pendingRequestsPerDevice * limits.controlMessageBytes;

interface Creation {
  sessionId: string;
  session?: RecordedSession;
  cancelled: boolean;
  settled: Promise<void>;
  finish: () => void;
}

async function main(): Promise<void> {
  if (process.argv[2] !== "--agent" || !process.argv[3]) {
    throw new Error("The terminal recorder is started by kiteline-agent.");
  }

  const config = JSON.parse(process.argv[3]) as RecorderConfig;

  // Node writes to Windows stdout pipes synchronously, blocking stdin EOF and the drain timer.
  const output: Writable =
    process.platform === "win32"
      ? createWriteStream("", { fd: process.stdout.fd, autoClose: false })
      : process.stdout;

  const writer: JsonWriter = new JsonWriter(output);
  const sessions = new Map<string, RecordedSession>();
  const creations = new Map<string, Creation>();
  const retiring = new Map<string, Promise<void>>();
  const shutdown: RecorderShutdown = new RecorderShutdown();
  const endRequests: Set<Promise<void>> = new Set();
  let outputError: Error | undefined;

  function retire(session: RecordedSession, reason?: SessionCloseReason): Promise<void> {
    const id = session.options.sessionId;

    if (sessions.get(id) === session) {
      sessions.delete(id);
    }

    const previous = retiring.get(id);

    if (previous) {
      return previous;
    }

    const cleanup = session.close(reason).then(() => {
      for (const [id, owner] of creations) {
        if (owner.session === session) {
          creations.delete(id);
        }
      }

      if (retiring.get(id) === cleanup) {
        retiring.delete(id);
      }
    });

    retiring.set(id, cleanup);

    void cleanup.catch((error: unknown) => {
      console.error(error);
      void close();
    });

    return cleanup;
  }

  function emit(message: RecorderMessage, owner?: string): boolean {
    // A large burst can exceed the IPC budget. Only the newest unsent projection matters.
    if (message.type === "program.status") {
      owner = `program:${message.sessionId}`;
      writer.discard(owner);
    }

    const accepted = writer.send(message, { owner });

    if (!accepted && message.type === "ended") {
      console.error(`Could not deliver the terminal end result for ${message.sessionId}`);
      process.exitCode = 1;
      void close();
    } else if (!accepted && !owner) {
      void close();
    }

    return accepted;
  }

  async function cancelCreation(creation: Creation): Promise<void> {
    creation.cancelled = true;
    const stopped: Promise<void> | undefined = creation.session && retire(creation.session);

    await creation.settled;
    await stopped;
  }

  async function startCreation(session: RecordedSession): Promise<TerminalIdentity> {
    const { sessionId } = session.options;

    try {
      return await session.start();
    } catch (error) {
      if (error instanceof AppError && error.code === recorderStartupCheckFailed) {
        try {
          await retire(session);
        } catch (cleanupError) {
          throw new OperationError(
            recorderStartupCheckFailed,
            `${error.message}; recording cleanup failed: ${asError(cleanupError).message}`,
            "unknown",
            { sessionId },
          );
        }
      } else if (session.control.spawnedControlClient) {
        // A control client can lose its connection after starting the pane.
        throw OperationError.from(asError(error), "unknown", { sessionId });
      }

      throw error;
    }
  }

  async function request(message: RecorderRequest): Promise<void> {
    if (shutdown.started) {
      return;
    }

    // Admission precedes every await, including waiting for an older recording to close.
    let creation: Creation | undefined;

    if (message.type === "create") {
      let finish!: () => void;

      creation = {
        sessionId: message.sessionId,
        cancelled: false,
        settled: new Promise<void>((resolve) => (finish = resolve)),
        finish,
      };

      creations.set(message.id, creation);
    }

    try {
      let result: unknown;

      if (message.type === "cancelCreate") {
        const creation = creations.get(message.createId);

        if (creation) {
          if (creation.sessionId !== message.sessionId) {
            throw new AppError("conflict", "Creation identity does not match");
          }

          await cancelCreation(creation);
        }

        result = {};
      } else if (message.type === "create" || message.type === "recover") {
        await retiring.get(message.sessionId);
        if (shutdown.started || creation?.cancelled) {
          throw new AppError("cancelled", "Terminal creation interrupted");
        }

        const existing = sessions.get(message.sessionId);

        if (existing && message.type === "create") {
          throw new AppError("conflict", "Session already exists");
        }

        const session =
          existing ??
          new RecordedSession(
            message,
            config,
            emit,
            () => {
              void retire(session);
            },
            shutdown,
          );

        sessions.set(message.sessionId, session);
        if (creation) {
          creation.session = session;
        }

        // An accepted end waits for startup to finish, even when reconnecting to tmux.
        const interruptStartup = (): void => {
          session.control.forceClose(
            new AppError(
              "timeout",
              "Terminal recording startup timed out during recorder shutdown",
            ),
          );
        };

        shutdown.startupDeadline.addEventListener("abort", interruptStartup);
        try {
          result = message.type === "create" ? await startCreation(session) : await session.start();
        } finally {
          shutdown.startupDeadline.removeEventListener("abort", interruptStartup);
        }
      } else {
        const session = sessions.get(message.sessionId);

        if (message.type === "cancelWait") {
          session?.model.cancelWait(message.requestId);

          return;
        }

        if (!session) {
          if (message.type === "detach" || message.type === "consumed") {
            return;
          }

          if (message.type === "end") {
            // The agent can release the socket after this reply, even if create timed out.
            const pending: Creation[] = [...creations.values()].filter(
              (candidate: Creation): boolean =>
                candidate.sessionId === message.sessionId && !candidate.session,
            );

            await Promise.all(pending.map(cancelCreation));
          }

          throw new AppError("recording_unavailable", "Terminal recording is unavailable");
        }

        switch (message.type) {
          case "activity":
            result = await session.model.activity();
            break;
          case "snapshot":
            result = await session.observe(() => session.model.observe(message.options));

            break;
          case "wait":
            result = await session.observe(() =>
              session.model.wait(message.options, message.deadline, message.id),
            );

            break;
          case "inputDecision":
            session.input.applyInputDecision(message.requestId, message.decision);

            return;
          case "session.send":
          case "session.resize":
            result = await session.input.operation(message);
            break;
          case "attach":
            await session.attach(message.attachmentId, message.history);
            result = {};
            break;
          case "end":
            await session.end();
            result = {};
            break;
          case "redraw":
            await session.input.redraw(message.id);
            result = {};
            break;
          case "detach":
            writer.discard(message.attachmentId);
            session.detach(message.attachmentId);

            return;
          case "consumed":
            session.consumed(message.attachmentId, message.bytes);

            return;
          case "input":
            if (session.acceptsInput(message.attachmentId)) {
              session.input.input(message.attachmentId, Buffer.from(message.dataBase64, "base64"));
            }

            return;
          case "paste":
            if (session.acceptsInput(message.attachmentId)) {
              session.input.paste(message.attachmentId, message.text);
            }

            return;
          case "resize":
            if (session.acceptsInput(message.attachmentId)) {
              session.input.resize(message.attachmentId, message.cols, message.rows);
            }

            return;
          default:
            throw new AppError("unsupported", "Unsupported recorder action");
        }
      }

      if ("id" in message) {
        const reply: RecorderMessage = {
          type: "reply",
          reply: { id: message.id, outcome: "succeeded", result },
        };

        if (message.type === "wait" || message.type === "snapshot") {
          if (
            !writer.send(reply, { owner: "observations", maxPendingBytes: observationReplyBytes })
          ) {
            throw new AppError("busy", "Terminal observation backlog is full");
          }
        } else {
          emit(reply);
        }
      }
    } catch (error) {
      if ("id" in message) {
        emit({ type: "reply", reply: errorReply(message.id, error) });
      } else if ("attachmentId" in message) {
        emit({
          type: "frame",
          sessionId: message.sessionId,
          attachmentId: message.attachmentId,
          frame: { type: "input.error", ...asError(error), outcome: "failed" },
        });
      }
    } finally {
      if (creation && message.type === "create") {
        creation.finish();
        if (!creation.session) {
          creations.delete(message.id);
        }
      }
    }
  }

  async function close(): Promise<void> {
    if (shutdown.started) {
      return;
    }

    shutdown.begin();
    for (const creation of creations.values()) {
      creation.cancelled = true;
    }

    // An accepted end can still be reading the exit status and preparing its final screen.
    const endings: PromiseSettledResult<void>[] = await Promise.allSettled(endRequests);

    const stopping: SessionCloseReason = {
      type: "shutdown",
      controlDeadline: shutdown.controlDeadline(),
    };

    const results = await Promise.allSettled(
      [
        ...new Set([
          ...sessions.values(),
          ...[...creations.values()].flatMap((creation) =>
            creation.session ? [creation.session] : [],
          ),
        ]),
      ].map((session: RecordedSession): Promise<void> => retire(session, stopping)),
    );

    await Promise.all([...creations.values()].map((creation) => creation.settled));
    const cleanup = await Promise.allSettled([...retiring.values()]);

    for (const result of [...endings, ...results, ...cleanup]) {
      if (result.status === "rejected") {
        console.error(result.reason);
        process.exitCode = 1;
      }
    }

    process.stdin.destroy();

    try {
      if (outputError) {
        throw outputError;
      }

      await writer.drainAndClose(shutdown.outputDrainTimeoutMs());
    } catch (error) {
      console.error(`Could not deliver terminal recorder output: ${asError(error).message}`);

      if (process.platform === "win32") {
        // Normal Node shutdown can wait for a blocked file write on a worker thread.
        process.kill(process.pid, "SIGKILL");
      }

      process.exit(1);
    }
  }

  readLines(
    process.stdin,
    (line: Buffer): void => {
      const message: RecorderRequest = JSON.parse(line.toString());
      const handled: Promise<void> = request(message);

      if (message.type === "end") {
        endRequests.add(handled);

        void handled.finally((): void => {
          endRequests.delete(handled);
        });
      }
    },
    (error) => {
      console.error(error.message);
      void close();
    },
  );

  process.stdin.on("end", () => void close());

  output.on("error", (error: Error): void => {
    outputError = error;
    writer.close();
    void close();
  });

  process.on("SIGTERM", () => void close());
}

main().catch((error: unknown) => {
  console.error(asError(error).message);
  process.exitCode = 1;
});
