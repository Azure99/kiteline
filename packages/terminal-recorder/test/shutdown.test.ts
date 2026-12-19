import { afterEach, expect, type MockInstance, test, vi } from "vitest";
import { recorderShutdown as budget } from "@kiteline/shared/protocol/ipc";
import { RecorderShutdown } from "../src/shutdown.js";

const commandBudgetMs: number = budget.totalMs - budget.controlCloseMs - budget.outputDrainMs;

afterEach((): void => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("shutdown interrupts startup and both new and in-flight tmux commands before cleanup", (): void => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const shutdown: RecorderShutdown = new RecorderShutdown();
  const inFlight: AbortSignal = shutdown.commandDeadline();

  shutdown.begin();
  const acceptedEnd: AbortSignal = shutdown.commandDeadline();

  vi.advanceTimersByTime(commandBudgetMs - 1);
  expect(inFlight.aborted).toBe(false);
  expect(acceptedEnd.aborted).toBe(false);

  vi.advanceTimersByTime(1);
  expect(inFlight.aborted).toBe(true);
  expect(acceptedEnd.aborted).toBe(true);
  expect(shutdown.startupDeadline.aborted).toBe(true);
  expect(shutdown.controlDeadline().aborted).toBe(false);
  expect(shutdown.outputDrainTimeoutMs()).toBe(budget.outputDrainMs);
});

test("delayed commands and control checks cannot reclaim the output drain budget", (): void => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const clock: MockInstance<typeof performance.now> = vi.spyOn(performance, "now");
  const shutdown: RecorderShutdown = new RecorderShutdown();

  shutdown.begin();
  // Resume the event loop after a stall, before any queued timer callbacks run.
  clock.mockReturnValue(commandBudgetMs);
  expect(shutdown.commandDeadline().aborted).toBe(true);

  clock.mockReturnValue(budget.totalMs - budget.outputDrainMs);
  expect(shutdown.controlDeadline().aborted).toBe(true);
  expect(shutdown.outputDrainTimeoutMs()).toBe(budget.outputDrainMs);

  clock.mockReturnValue(budget.totalMs - 1);
  expect(shutdown.outputDrainTimeoutMs()).toBe(1);

  clock.mockReturnValue(budget.totalMs);
  expect(shutdown.outputDrainTimeoutMs()).toBe(0);
});
