import { rm } from "node:fs/promises";
import { afterEach, expect, TestRunner, test, vi } from "vitest";
import { removeTerminalDirectory } from "./support/terminal.js";

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  rm: vi.fn(),
}));

vi.mock("node:timers/promises", () => ({
  setTimeout: (delay: number): Promise<void> =>
    new Promise((resolve) => globalThis.setTimeout(resolve, delay)),
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(rm).mockReset();
  // These simulated failures are not Windows cleanup observations.
  const task = TestRunner.getCurrentTest();

  if (task) {
    delete task.meta.terminalDirectoryCleanup;
  }
});

test("a successful removal does not record a cleanup retry", async () => {
  vi.mocked(rm).mockResolvedValue(undefined);
  await removeTerminalDirectory("fixture");
  expect(rm).toHaveBeenCalledExactlyOnceWith("fixture", { recursive: true, force: true });
  expect(TestRunner.getCurrentTest()?.meta.terminalDirectoryCleanup).toBeUndefined();
});

test.each([
  { platform: "linux", code: "EBUSY" },
  { platform: "darwin", code: "EBUSY" },
  { platform: "win32", code: "EPERM" },
])("$platform $code preserves the original failure without retrying", async (scenario) => {
  Object.defineProperty(process, "platform", { value: scenario.platform });
  const failure = Object.assign(new Error("directory removal failed"), { code: scenario.code });

  vi.mocked(rm).mockRejectedValue(failure);
  await expect(removeTerminalDirectory("fixture")).rejects.toBe(failure);
  expect(rm).toHaveBeenCalledTimes(1);
  expect(TestRunner.getCurrentTest()?.meta.terminalDirectoryCleanup).toBeUndefined();
});

test("Windows EBUSY retries within 100 ms and records each trigger and final elapsed time", async () => {
  Object.defineProperty(process, "platform", { value: "win32" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const failure = Object.assign(new Error("directory busy"), { code: "EBUSY" });
  const removalTimes: number[] = [];
  const busyFailures = 2;

  vi.mocked(rm).mockImplementation(async () => {
    removalTimes.push(performance.now());
    if (removalTimes.length <= busyFailures) {
      throw failure;
    }
  });

  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const removing = removeTerminalDirectory("fixture");

  await vi.advanceTimersByTimeAsync(100);
  expect(removalTimes.length).toBeGreaterThanOrEqual(2);
  expect(removalTimes[1]).toBeLessThanOrEqual(100);
  await vi.runAllTimersAsync();
  await removing;
  expect(rm).toHaveBeenCalledTimes(busyFailures + 1);
  expect(log).toHaveBeenCalledTimes(busyFailures);
  const records = TestRunner.getCurrentTest()?.meta.terminalDirectoryCleanup;

  expect(records).toHaveLength(busyFailures);
  for (let index = 0; index < busyFailures; index++) {
    const trigger = {
      test: expect.any(String),
      file: expect.any(String),
      path: "fixture",
      attempt: index + 1,
      elapsedMs: removalTimes[index],
      budgetMs: 10000,
    };

    expect(records?.[index]).toMatchObject(trigger);
    const message = log.mock.calls[index]?.[0];

    expect(message).toEqual(expect.stringMatching(/^terminal-directory-cleanup /));

    expect(JSON.parse(String(message).slice("terminal-directory-cleanup ".length))).toMatchObject({
      ...trigger,
      outcome: "retry",
    });
  }

  expect(records?.at(-1)).toMatchObject({
    outcome: "removed",
    totalElapsedMs: removalTimes.at(-1),
  });

  expect(records?.at(-1)?.totalElapsedMs).toBeLessThanOrEqual(10000);
});

test("Windows EBUSY stops at 10 seconds and preserves the first error with attempts and elapsed time", async () => {
  Object.defineProperty(process, "platform", { value: "win32" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const failure = Object.assign(new Error("original directory busy"), { code: "EBUSY" });
  const laterFailure = Object.assign(new Error("later directory busy"), { code: "EBUSY" });

  vi.mocked(rm).mockRejectedValueOnce(failure).mockRejectedValue(laterFailure);
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const removing = removeTerminalDirectory("fixture").catch((error: unknown) => error);

  await vi.advanceTimersByTimeAsync(10000);
  expect(await removing).toBe(failure);
  const removalAttempts = vi.mocked(rm).mock.calls.length;

  expect(removalAttempts).toBeGreaterThan(1);
  const records = TestRunner.getCurrentTest()?.meta.terminalDirectoryCleanup;

  expect(records).toHaveLength(removalAttempts);
  expect(log).toHaveBeenCalledTimes(removalAttempts);
  for (let index = 0; index < removalAttempts; index++) {
    expect(records?.[index]).toMatchObject({ attempt: index + 1, budgetMs: 10000 });
    expect(records?.[index]?.elapsedMs).toBeLessThan(10000);
  }

  const elapsedMs = records?.at(-1)?.totalElapsedMs;

  expect(elapsedMs).toBeGreaterThan(0);
  expect(elapsedMs).toBeLessThanOrEqual(10000);
  expect(records?.at(-1)?.outcome).toBe("exhausted");

  expect(failure).toMatchObject({
    code: "EBUSY",
    message: expect.stringContaining(`${removalAttempts} attempts, ${elapsedMs} ms elapsed`),
  });

  await vi.advanceTimersByTimeAsync(1000);
  expect(rm).toHaveBeenCalledTimes(removalAttempts);
});
