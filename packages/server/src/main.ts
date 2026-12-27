import { chmod, mkdir } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { appVersion, string } from "@kiteline/shared/protocol";
import { serverConfig } from "./config.js";

const usage =
  "Usage: kiteline-server [serve | setup-token | reset-password] [--data-dir DIR] | --version | --help";

const options = {
  "data-dir": { type: "string" },
  version: { type: "boolean" },
  help: { type: "boolean" },
} as const;

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options });

  if (values.help || values.version) {
    const hasServiceArgs = positionals.length > 0 || values["data-dir"] !== undefined;

    if (hasServiceArgs || (values.help && values.version)) {
      throw new Error(usage);
    }

    console.log(values.help ? usage : appVersion);

    return;
  }

  const command = positionals[0] ?? "serve";

  if (positionals.length > 1 || !["serve", "setup-token", "reset-password"].includes(command)) {
    throw new Error(usage);
  }

  if (values["data-dir"] !== undefined) {
    process.env.KITELINE_DATA_DIR = string(values["data-dir"], "data directory");
  }

  const config = serverConfig();

  // Loading either module prints Node's SQLite warning, even for --help.
  const { Store } = await import("./store.js");
  const { createKitelineServer } = await import("./app.js");

  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  await chmod(config.dataDir, 0o700);

  const store = new Store(config.dataDir);

  try {
    if (command !== "serve") {
      if (command === "setup-token") {
        console.log(store.newSetupToken());
      } else if (command === "reset-password") {
        const output = new Writable({
          write(_chunk, _encoding, callback) {
            callback();
          },
        });

        const reader = createInterface({
          input: process.stdin,
          output,
          terminal: !!process.stdin.isTTY,
        });

        const closed = new AbortController();

        reader.once("close", () => closed.abort());
        process.stdout.write("New password: ");
        let value: string;

        try {
          value = await reader.question("", { signal: closed.signal });
        } finally {
          reader.close();
          output.end();
          process.stdout.write("\n");
        }

        await store.resetPassword(value);

        console.log(
          "Password updated. All web login sessions and CLI credentials have been invalidated.",
        );
      }

      return;
    }

    const setupToken = store.ensureSetupToken();

    if (setupToken) {
      console.log(`Kiteline setup token: ${setupToken}`);
    }

    const app = createKitelineServer(config, store);

    try {
      await new Promise<void>((resolve, reject) => {
        app.server.once("error", reject);
        app.server.listen(config.port, config.hostname, resolve);
      });

      const host = config.hostname.includes(":") ? `[${config.hostname}]` : config.hostname;

      await new Promise<void>((resolve) => {
        process.once("SIGINT", resolve);
        process.once("SIGTERM", resolve);

        console.log(`Kiteline listening on http://${host}:${config.port}`);
      });
    } finally {
      await app.close();
    }
  } finally {
    store.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
