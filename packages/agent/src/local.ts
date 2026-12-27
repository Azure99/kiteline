import { createServer, request, type Server } from "node:http";
import { createHash } from "node:crypto";
import { chmod, realpath, rm } from "node:fs/promises";
import type { Socket } from "node:net";
import { join } from "node:path";
import { PrivatePipe, connectPrivatePipe } from "@kiteline/shared/windows/pipe";
import { windowsNative } from "@kiteline/shared/windows/native";
import { ApiError, versionedPath } from "@kiteline/shared/protocol/client";
import {
  AppError,
  OperationError,
  asError,
  errorReply,
  limits,
  record,
  isWriteRpc,
  string,
  type Reply,
} from "@kiteline/shared/protocol";
import { agentConfig, type AgentConfig } from "./config.js";
import type { HereLocalClient, HereRequest } from "@kiteline/shared/protocol/ipc";
import type { DoctorReport } from "./doctor.js";
import { checkRunDir } from "./terminal/paths.js";
import { agentLimits } from "./limits.js";

const rpcEndpoint = "/rpc";
const versionedRpcEndpoint = versionedPath(rpcEndpoint);

async function localEndpoint(runDir: string) {
  if (process.platform !== "win32") {
    return join(runDir, "agent.sock");
  }

  const identity = windowsNative().identity();

  const name = createHash("sha256")
    .update(identity.sid)
    .update("\0")
    .update(await realpath(runDir))
    .digest("hex");

  return `\\\\.\\pipe\\kiteline-${name}`;
}

export class LocalServer {
  private server?: Server;
  private socketPath?: string;
  private pipe?: PrivatePipe;
  private readonly connections = new Set<Socket>();
  private closing?: Promise<void>;
  constructor(
    private config: AgentConfig,
    private dispatch: (
      method: string,
      params: Record<string, unknown>,
      signal: AbortSignal,
    ) => Promise<unknown>,
  ) {}

  async start() {
    checkRunDir(this.config.runDir);
    this.socketPath = await localEndpoint(this.config.runDir);
    if (process.platform !== "win32") {
      await rm(this.socketPath, { force: true });
    }

    const server = createServer(async (request, response) => {
      const controller = new AbortController();

      const timeout = setTimeout(
        () => controller.abort(new AppError("timeout", "Local operation timed out")),
        this.config.limits.rpcTimeout,
      );

      response.on("close", () => {
        if (!response.writableEnded) {
          controller.abort(new AppError("cancelled", "Local request disconnected"));
        }
      });

      try {
        if (request.method !== "POST" || request.url?.split("?")[0] !== rpcEndpoint) {
          throw new AppError("not_found", "Unknown local endpoint");
        }

        const chunks: Buffer[] = [];
        let bytes = 0;

        for await (const part of request) {
          const chunk = Buffer.from(part as Uint8Array);

          bytes += chunk.length;
          if (bytes > limits.controlMessageBytes) {
            throw new AppError("limit_exceeded", "Local request is too large");
          }

          chunks.push(chunk);
        }

        const body = record(JSON.parse(Buffer.concat(chunks).toString()));

        let result: unknown;

        if (request.url === versionedRpcEndpoint) {
          result = await this.dispatch(string(body.method), record(body.params), controller.signal);
        } else {
          const detail = "Use kiteline-agent from the same release as the running agent.";

          if (request.url !== rpcEndpoint || body.method !== "doctor") {
            throw new AppError("version_mismatch", detail);
          }

          // Legacy doctor treats every RPC failure as a reason to try offline checks and can exit 0.
          result = {
            items: [
              { name: "Local connection", status: "error", detail: "version_mismatch: " + detail },
            ],
          } satisfies DoctorReport;
        }

        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ id: "local", outcome: "succeeded", result }));
      } catch (error) {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(errorReply("local", error)));
      } finally {
        clearTimeout(timeout);
      }
    });

    this.server = server;
    if (process.platform === "win32") {
      server.setTimeout(this.config.limits.rpcTimeout);

      this.pipe = new PrivatePipe(
        this.socketPath,
        (socket) => {
          this.connections.add(socket);
          socket.once("close", () => this.connections.delete(socket));
          server.emit("connection", socket);
        },
        (error) => {
          console.error("Local pipe failed:", error);
          void this.close().catch((error: unknown) => console.error(error));
        },
      );

      return;
    }

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.socketPath, resolve);
    });

    await chmod(this.socketPath, 0o600);
  }

  close() {
    return (this.closing ??= this.finishClose());
  }

  private async finishClose() {
    const server = this.server;

    if (!server) {
      return;
    }

    if (process.platform === "win32") {
      try {
        await this.pipe?.close();
      } finally {
        // HTTP does not track sockets delivered without server.listen().
        await Promise.all(
          [...this.connections].map(async (socket) => {
            const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));

            socket.destroy();
            await closed;
          }),
        );
      }

      return;
    }

    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(this.socketPath!, { force: true });
  }
}

export async function localRequest<T>(
  config: Pick<AgentConfig, "runDir"> & { limits: Pick<AgentConfig["limits"], "rpcTimeout"> },
  method: string,
  params: Record<string, unknown> = {},
  requestSignal?: AbortSignal,
): Promise<T> {
  const rpcTimeout = AbortSignal.timeout(config.limits.rpcTimeout + agentLimits.localClientGraceMs);
  const signal = requestSignal ? AbortSignal.any([rpcTimeout, requestSignal]) : rpcTimeout;
  let endpoint: string;

  try {
    endpoint = await localEndpoint(config.runDir);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw localConnectionFailure(error);
    }

    throw error;
  }

  const socket =
    process.platform === "win32"
      ? await connectPrivatePipe(endpoint, signal).catch((error: unknown) => {
          if (signal.aborted) {
            throw error;
          }

          throw localConnectionFailure(error);
        })
      : undefined;

  return new Promise<T>((resolve, reject) => {
    let responseLoss: "unknown" | undefined;

    function recordConnection(): void {
      if (isWriteRpc(method)) {
        responseLoss = "unknown";
      }
    }

    const fail = (error: unknown): void => {
      reject(responseLoss ? OperationError.from(asError(error), responseLoss) : error);
    };

    const disconnected = (error: Error): void => {
      if (signal.aborted) {
        fail(error);
      } else {
        reject(localConnectionFailure(error, responseLoss));
      }
    };

    const client = request(
      {
        socketPath: endpoint,
        createConnection: socket ? () => socket : undefined,
        method: "POST",
        // Legacy agents reject an unfamiliar path before reading any parameters.
        path: versionedRpcEndpoint,
        headers: { "content-type": "application/json" },
        signal,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let bytes = 0;

        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > limits.controlMessageBytes) {
            fail(new Error("Local result is too large"));
            response.destroy();
          } else {
            chunks.push(chunk);
          }
        });

        response.on("error", disconnected);

        response.on("end", () => {
          try {
            const reply = JSON.parse(Buffer.concat(chunks).toString()) as Reply<T>;

            if (reply.outcome === "succeeded") {
              if (!Object.hasOwn(reply, "result")) {
                throw new OperationError(
                  "io_error",
                  "The RPC reply is incomplete",
                  responseLoss ?? "failed",
                );
              }

              resolve(reply.result);
            } else {
              reject(OperationError.from(reply.error, reply.outcome, reply.result));
            }
          } catch (error) {
            fail(error);
          }
        });
      },
    );

    // The agent can receive the write and disconnect before Node emits finish.
    client.once("socket", (connection: Socket) => {
      if (connection.pending) {
        connection.once("connect", recordConnection);
      } else {
        recordConnection();
      }
    });

    client.on("error", disconnected);
    client.end(JSON.stringify({ method, params }));
  });
}

function localConnectionFailure(error: unknown, outcome?: "unknown"): ApiError {
  const failure = new ApiError(
    "offline",
    "Cannot reach the local agent. It may be stopped or using a different OS user or run directory. Check with the device owner.",
    outcome,
  );

  failure.category = "connection";
  failure.cause = error;

  return failure;
}

export { appVersion } from "@kiteline/shared/protocol";

// A standalone CLI loads this client from the installed agent. Send plain
// replies across the package boundary so error classes need not be shared.
export async function openLocalClient(): Promise<HereLocalClient> {
  const config = await agentConfig();

  return async <M extends keyof HereRequest>(
    method: M,
    params: HereRequest[M]["params"],
  ): Promise<Reply<HereRequest[M]["result"]>> => {
    try {
      const result = await localRequest<HereRequest[M]["result"]>(config, method, params);

      return { id: "local", outcome: "succeeded", result };
    } catch (error) {
      if (error instanceof ApiError && error.code === "offline") {
        return {
          id: "local",
          outcome: error.outcome === "unknown" ? "unknown" : "failed",
          error: { code: "offline", message: error.message },
        };
      }

      return errorReply("local", error);
    }
  };
}
