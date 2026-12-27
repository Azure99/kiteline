import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["scripts/browser/*.test.ts"],
    testTimeout: 30_000,
    expect: { poll: { timeout: 10_000 } },
  },
});
