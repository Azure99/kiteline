import { vi } from "vitest";

// Windows starts the task bootstrap relative to TaskProcess in the compiled output.
vi.mock("../../packages/agent/src/tasks/process.js", async (importOriginal) =>
  process.platform === "win32"
    ? import("../../packages/agent/dist/tasks/process.js")
    : importOriginal(),
);
