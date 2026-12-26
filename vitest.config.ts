import { defineConfig } from "vitest/config";
import { xtermAlias, xtermTransform } from "./packages/web/xterm-config.js";

// Several native Git or tmux processes in one Windows test can outlast Vitest's default.
const windowsTestTimeoutMs: number = 15_000;

export default defineConfig({
  resolve: { alias: xtermAlias },
  oxc: xtermTransform,
  test: {
    testTimeout: process.platform === "win32" ? windowsTestTimeoutMs : undefined,
    include: [
      "packages/{server,agent,terminal-recorder,web,cli}/test/**/*.test.ts",
      "scripts/**/*.test.mjs",
    ],
  },
});
