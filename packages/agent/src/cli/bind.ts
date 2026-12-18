import { createInterface } from "node:readline/promises";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { lstat } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  AppError,
  OperationError,
  asError,
  limits,
  peerErrorCode,
  record,
  string,
} from "@kiteline/shared/protocol";
import { atomicJson } from "@kiteline/shared/node/files";
import { fetchServerJson } from "@kiteline/shared/node/network";
import { CliInputError } from "@kiteline/shared/node/cli";
import { agentConfig, privateDirectory, stateFiles, type Identity } from "../config.js";
import { lockAgentState } from "../state-lock.js";

async function input(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    let result = "";

    for await (const part of process.stdin) {
      result += part.toString();
      if (result.length > 4096) {
        throw new CliInputError("invalid_argument", "Input is too long");
      }
    }

    return result.trim();
  }

  const reader = createInterface({ input: process.stdin, output: process.stdout });

  try {
    return (await reader.question(prompt)).trim();
  } finally {
    reader.close();
  }
}

export async function bindCli(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: { server: { type: "string" }, "if-unbound": { type: "boolean" } },
  });

  let server: URL;

  try {
    server = new URL(string(values.server, "server"));
  } catch (error) {
    throw new CliInputError(
      "invalid_argument",
      error instanceof AppError ? error.message : "server must be a valid HTTP or HTTPS URL",
    );
  }

  if (server.protocol !== "http:" && server.protocol !== "https:") {
    throw new CliInputError("invalid_argument", "server must use HTTP or HTTPS");
  }

  const config = await agentConfig().catch((error: unknown) => {
    throw CliInputError.from(error);
  });

  let releaseState: (() => Promise<void>) | undefined;

  try {
    await privateDirectory(config.dataDir);
    releaseState = await lockAgentState(config.dataDir);
    if (values["if-unbound"]) {
      const exists = await lstat(resolve(config.dataDir, stateFiles.connection)).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") {
            return false;
          }

          throw error;
        },
      );

      if (exists) {
        throw new Error(
          "This installation is already bound; the existing device identity is retained. Use kiteline-agent run. To bind again, stop the existing instance first, then explicitly run kiteline-agent bind.",
        );
      }
    }

    const code = await input("Binding code: ");
    let result: { identity: Identity } | { error: AppError };

    try {
      const response = await fetchServerJson(new URL("/api/agent/bind", server), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, name: hostname() }),
        signal: AbortSignal.timeout(limits.interactionTimeout),
      });

      const value = record(response.body);

      if (response.ok) {
        result = {
          identity: {
            deviceId: string(value.deviceId),
            deviceToken: string(value.deviceToken),
            server: server.origin,
          },
        };
      } else {
        const error = record(value.error);

        result = {
          error: new AppError(peerErrorCode(string(error.code)), string(error.message)),
        };
      }
    } catch (error) {
      const failure = new OperationError(
        "io_error",
        "Binding result is unknown. Sign in to the web app and check this binding. If the code was consumed but no credentials were saved locally, delete the device and bind again with a new code.",
        "unknown",
      );

      failure.cause = error;
      throw failure;
    }

    if ("error" in result) {
      throw result.error;
    }

    const identity = result.identity;

    try {
      await atomicJson(resolve(config.dataDir, stateFiles.connection), identity);
    } catch (error) {
      const detail = asError(error);

      throw new OperationError(
        detail.code,
        `Device ${identity.deviceId} was registered but its credentials were not saved; delete it in the web app and bind again.`,
        "partial",
        { deviceId: identity.deviceId },
        detail,
      );
    }

    console.log(`Device bound: ${identity.deviceId}`);
  } finally {
    await releaseState?.();
  }
}
