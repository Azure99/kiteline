import { randomBytes } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";
import { TestRunner } from "vitest";
import type { CreateTerminal } from "@kiteline/shared/protocol/ipc";
import { powershellQuote, shellQuote } from "@kiteline/shared/template";
import { createNodeCommand, powershellPath } from "../../../../scripts/test-support/terminal.js";
import { writePendingTerminalConfig, shellWords } from "@kiteline/shared/terminal/node";
import { startTerminalServer } from "@kiteline/shared/terminal/windows";
import { windowsNative } from "@kiteline/shared/windows/native";

export const terminalShell = process.platform === "win32" ? powershellPath() : "/bin/bash";
const directoryCleanupBudgetMs = 10000;

export async function terminalDirectory(): Promise<string> {
  if (process.platform !== "win32") {
    return mkdtemp(join(tmpdir(), "kt-"));
  }

  const directory = join(tmpdir(), `kt-${randomBytes(6).toString("hex")}`);

  windowsNative().privateDirectory(directory);

  return directory;
}

interface DirectoryCleanupAttempt {
  test: string;
  file: string;
  path: string;
  attempt: number;
  elapsedMs: number;
  budgetMs: number;
  outcome: "retry" | "removed" | "exhausted";
  totalElapsedMs?: number;
}

declare module "vitest" {
  interface TaskMeta {
    terminalDirectoryCleanup?: DirectoryCleanupAttempt[];
  }
}

export async function removeTerminalDirectory(directory: string): Promise<void> {
  const task = TestRunner.getCurrentTest();
  const startedAt = performance.now();
  const deadline = startedAt + directoryCleanupBudgetMs;
  let attempt = 0;
  let firstBusyError: Error | undefined;
  let lastRecord: DirectoryCleanupAttempt | undefined;

  while (true) {
    attempt++;
    try {
      await rm(directory, { recursive: true, force: true });
      if (lastRecord) {
        lastRecord.outcome = "removed";
        lastRecord.totalElapsedMs = Math.round(performance.now() - startedAt);
      }

      return;
    } catch (error) {
      if (
        process.platform !== "win32" ||
        !(error instanceof Error && "code" in error && error.code === "EBUSY")
      ) {
        throw error;
      }

      firstBusyError ??= error;

      const record: DirectoryCleanupAttempt = {
        test: task?.name ?? "unknown test",
        file: task?.file.filepath ?? "unknown file",
        path: directory,
        attempt,
        elapsedMs: Math.round(performance.now() - startedAt),
        budgetMs: directoryCleanupBudgetMs,
        outcome: "retry",
      };

      console.info("terminal-directory-cleanup " + JSON.stringify(record));
      if (task) {
        (task.meta.terminalDirectoryCleanup ??= []).push(record);
      }

      lastRecord = record;
    }

    // Observed Windows cleanup briefly returned EBUSY; the cause was not identified.
    const remainingMs = deadline - performance.now();

    if (remainingMs > 0) {
      await setTimeout(Math.min(attempt === 1 ? 50 : 100, remainingMs));
    }

    if (performance.now() >= deadline) {
      if (lastRecord) {
        lastRecord.outcome = "exhausted";
        lastRecord.totalElapsedMs = Math.round(performance.now() - startedAt);
      }

      firstBusyError.message += ` (terminal directory cleanup: ${attempt} attempts, ${Math.round(performance.now() - startedAt)} ms elapsed)`;
      throw firstBusyError;
    }
  }
}

export function terminalCommand(args: string[]): string {
  if (process.platform !== "win32") {
    return "exec " + shellWords(args);
  }

  const wrapper = fileURLToPath(new URL("./spawn-terminal.mjs", import.meta.url));
  // PowerShell's native argument handling must preserve quotes inside the child's argv.
  const parameters = Buffer.from(JSON.stringify(args)).toString("base64");
  const invocation = [process.execPath, wrapper, parameters].map(powershellQuote).join(" ");

  return `& ${invocation}; exit $LASTEXITCODE`;
}

export const nodeCommand = createNodeCommand(
  { powershellQuote, shellQuote },
  { finishShell: false },
);

export const finishingNodeCommand = createNodeCommand(
  { powershellQuote, shellQuote },
  { finishShell: true },
);

export async function prepareTerminal(options: CreateTerminal): Promise<() => Promise<void>> {
  const workspace = openSync(options.workspacePath, "r");
  let server: Awaited<ReturnType<typeof startTerminalServer>> | undefined;

  try {
    if (process.platform === "win32") {
      server = await startTerminalServer(options, 5000, workspace);
    } else {
      await writePendingTerminalConfig(options, workspace);
    }
  } catch (error) {
    closeSync(workspace);
    throw error;
  }

  return async (): Promise<void> => {
    closeSync(workspace);
    if (server) {
      await server.job.stop();
      await server.drained;
    }
  };
}
