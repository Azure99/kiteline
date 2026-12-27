import { afterEach, expect, test, vi } from "vitest";
import {
  AppError,
  OperationError,
  type Session,
  type TerminalEndedResult,
} from "@kiteline/shared/protocol";
import { ApiError } from "@kiteline/shared/protocol/client";
import {
  CliInputError,
  reportFailure,
  sessionLines,
  writeScreenResult,
} from "@kiteline/shared/node/cli";
import { terminalScreen } from "./support/terminal-screen.js";

const originalExitCode = process.exitCode;

afterEach(() => {
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
});

test.each([
  { error: new CliInputError("invalid_argument", "Bad option"), exit: 2 },
  { error: new AppError("io_error", "Execution failed"), exit: 1 },
  { error: new OperationError("invalid_argument", "Rejected by agent", "failed"), exit: 1 },
  { error: new ApiError("invalid_argument", "Rejected by device", "failed"), exit: 1 },
  {
    error: new OperationError("io_error", "Some work finished", "partial", { sessionId: "s" }),
    exit: 1,
  },
  { error: new OperationError("io_error", "Unconfirmed", "unknown"), exit: 3 },
])("error classification determines management exit $exit", ({ error, exit }) => {
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);

  reportFailure(error, { json: true, verification: "kiteline targets --json" });
  expect(process.exitCode).toBe(exit);

  expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toHaveProperty(
    "error.message",
    error.message,
  );

  expect(stderr).not.toHaveBeenCalled();
});

test("text end results mark the absent final screen and keep diagnostics out of stdout", () => {
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);

  writeScreenResult({ reason: "ended", exitCode: 7, explicit: false }, {});
  expect(stdout).not.toHaveBeenCalled();
  expect(String(stderr.mock.calls[0]?.[0])).toContain("snapshot=unavailable\n");
});

test("the list shows an exited program awaiting cleanup in its registered slot", (): void => {
  const session: Session = {
    id: "shell",
    workspaceId: "project",
    name: "Shell",
    createdAt: "2026-12-09T00:00:00Z",
    historyLines: 100,
    state: "ended",
    webStatus: "unavailable",
  };

  expect(sessionLines([session])).toContain("ended (cleanup pending)  recording unavailable");
});

test("empty and absent status summaries have the same text meaning", () => {
  const session: Session = {
    id: "s",
    workspaceId: "w",
    name: "Shell",
    createdAt: "2026-12-09T00:00:00Z",
    historyLines: 100,
    state: "running",
    webStatus: "available",
  };

  expect(sessionLines([{ ...session, programStatus: { states: [], records: 0 } }])).toBe(
    sessionLines([session]),
  );
});

test("the list labels program reports and notices separately and distinguishes missing activity", (): void => {
  const createdAt: string = "2026-12-09T00:00:00.000Z";

  const session: Session = {
    id: "review",
    workspaceId: "project",
    name: "Review",
    createdAt,
    historyLines: 100,
    state: "running",
    webStatus: "available",
    lastInputAt: Date.parse(createdAt),
    status: {
      reportId: "question",
      programId: "tests",
      state: "blocked",
      kind: "question",
      app: "Runner",
      receivedAt: Date.parse("2026-12-09T00:01:00Z"),
      title: "Schedule",
      body: "Run all tests?",
    },
    pendingNotice: {
      reportId: "approval",
      state: "notice",
      receivedAt: Date.parse("2026-12-09T00:02:00Z"),
      title: "Review",
      body: "Check this file",
    },
  };

  const text: string = sessionLines([session]);

  expect(text).toContain(
    'Waiting  child "tests"  "Runner"  question  2026-12-09T00:01:00.000Z  "Schedule"  "Run all tests?"',
  );

  expect(text).toContain('Pending notice  2026-12-09T00:02:00.000Z  "Review"  "Check this file"');
  expect(text).toContain(`last input: ${createdAt}  last output: never`);

  expect(
    sessionLines([{ ...session, lastInputAt: undefined, activityUnavailable: true }]),
  ).toContain("last input: unavailable  last output: unavailable");
});

test.each([false, true])("a recorded-screen diagnostic remains visible with JSON=%s", (json) => {
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);

  const result: TerminalEndedResult = {
    reason: "ended",
    exitCode: 7,
    explicit: false,
    snapshot: terminalScreen(1, { screen: [{ text: "RECORDED", wrapped: false }] }),
    snapshotError: {
      code: "recording_unavailable",
      message: "Final screen may omit output written after recording stopped",
    },
  };

  writeScreenResult(result, { json });
  const output = stdout.mock.calls.map(([chunk]) => String(chunk)).join("");
  const diagnostic = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");

  if (json) {
    expect(JSON.parse(output)).toMatchObject({ outcome: "succeeded", result });
  } else {
    expect(output).toBe("RECORDED\n");
    expect(diagnostic).toContain("snapshotError=");
    expect(diagnostic).toContain(result.snapshotError?.message);
  }
});
