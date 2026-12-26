#!/usr/bin/env node
import { createInterface } from "node:readline";
import { appVersion, string, type CliCredential } from "@kiteline/shared/protocol";
import { ApiError } from "@kiteline/shared/protocol/client";
import { credentials, removeCredentials, saveCredentials, serverOrigin } from "./config.js";
import { help, parse } from "@kiteline/shared/node/cli";
import {
  writeResult,
  reportFailure,
  jsonRequested,
  guide,
  commandVerification,
  CliInputError,
} from "@kiteline/shared/node/cli";

for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") {
      throw error;
    }
  });
}

// Load command modules on demand so help and version checks skip network dependencies.
// Write each dynamic import target as a string literal; scripts/verify-modules.mjs loads them all.
async function run(): Promise<boolean | void> {
  const plan = parse(process.argv.slice(2));

  if (plan.command === "help") {
    return process.stdout.write(help(plan.requestedCommand));
  }

  if (plan.command === "version") {
    return process.stdout.write(appVersion + "\n");
  }

  if (plan.command === "guide") {
    return process.stdout.write(guide({ json: plan.json }));
  }

  if (plan.command === "terminal attach" || plan.command === "here") {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new CliInputError("invalid_argument", `${plan.command} requires stdin and stdout TTYs`);
    }

    if (process.platform === "win32" && !process.env.KITELINE_ATTACH_RESULT) {
      throw new CliInputError(
        "invalid_argument",
        `Windows ${plan.command} requires the kiteline.ps1 entry`,
      );
    }
  }

  const { client, remote } = await import("./client.js");

  async function session(api: ReturnType<typeof client>) {
    const value = await remote(api.api<CliCredential & { kind: string }>("/api/session"));

    if (value.kind !== "cli") {
      throw new ApiError("permission_denied", "A Web-issued CLI credential is required");
    }

    return value;
  }

  if (plan.command === "auth login") {
    const server = serverOrigin(plan.server);
    let token: string;

    if (plan.tokenStdin) {
      process.stdin.setEncoding("utf8");
      token = "";
      for await (const chunk of process.stdin) {
        token += chunk;
      }
    } else {
      if (!process.stdin.isTTY) {
        throw new CliInputError(
          "invalid_argument",
          "No TTY. Use --token-stdin to read a Web-issued token explicitly.",
        );
      }

      const prompt = createInterface({ input: process.stdin, output: process.stderr });

      try {
        const line = prompt[Symbol.asyncIterator]().next();

        process.stderr.write("Paste Web-issued CLI token: ");
        const { value, done } = await line;

        if (done) {
          throw new CliInputError("invalid_argument", "Token input closed without a token");
        }

        token = value;
      } finally {
        prompt.close();
      }
    }

    try {
      token = string(token.trim(), "token");
    } catch (error) {
      throw CliInputError.from(error);
    }

    const value = { server, token };
    const access = await session(client(value));

    await saveCredentials(value);
    if (process.env.KITELINE_URL !== undefined || process.env.KITELINE_TOKEN !== undefined) {
      process.stderr.write("Saved credentials; KITELINE_URL/KITELINE_TOKEN still override them.\n");
    }

    return writeResult(
      { server, ...access, source: "file" },
      `Saved ${access.name} for ${server}\nDevices: ${access.deviceIds.join(", ")}\nExpires: ${access.expiresAt ?? "never"}`,
      { json: plan.json },
    );
  }

  const auth = await credentials();
  const api = client(auth);

  if (plan.command === "here") {
    const { here } = await import("./here.js");

    return here(plan, api, auth);
  }

  if (plan.command === "terminal attach") {
    const { attach } = await import("./attach.js");

    return attach(plan, api, auth);
  }

  if (plan.command === "files download" || plan.command === "files upload") {
    const { files } = await import("./files.js");

    return files(plan, api);
  }

  if (plan.command === "auth status") {
    const access = await session(api);

    return writeResult(
      { server: auth.server, ...access, source: auth.source },
      `${access.name} at ${auth.server} (${auth.source})\nDevices: ${access.deviceIds.join(", ")}\nExpires: ${access.expiresAt ?? "never"}`,
      { json: plan.json },
    );
  }

  if (plan.command === "auth logout") {
    try {
      await remote(api.post("/api/logout"));
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== "unauthenticated") {
        return reportFailure(error, { json: plan.json, ...commandVerification("remote", plan) });
      }
    }

    await removeCredentials(auth);

    return writeResult(
      { revoked: true, source: auth.source },
      `Current token revoked or already invalid.${auth.source === "environment" ? " Remove KITELINE_URL/KITELINE_TOKEN from the calling environment." : " Saved credentials removed."}`,
      { json: plan.json },
    );
  }

  if (plan.command === "web url") {
    const { webUrl } = await import("./terminal.js");

    return webUrl(plan, api, auth.server);
  }

  if (
    plan.command === "targets" ||
    plan.command === "workspace list" ||
    plan.command === "shortcuts list"
  ) {
    const { metadata } = await import("./metadata.js");

    return metadata(plan, api);
  }

  if (plan.route === "terminal") {
    const { terminal } = await import("./terminal.js");

    return terminal(plan, api);
  }

  throw new CliInputError("invalid_argument", "Unknown command. Use --help.");
}

try {
  await run();
} catch (error) {
  reportFailure(error, {
    json: jsonRequested(process.argv.slice(2)),
  });
}
