import { taskOutputReadBytes } from "@kiteline/shared/protocol";

export const agentLimits = {
  maxTimerDelay: 2_147_483_647,
  localClientGraceMs: 1000,
  resultBytes: 512 * 1024,
  listPageEntries: 500,
  cursorLifetime: 60_000,
  cursorsPerDevice: 16,
  copyNameAttempts: 1000,
  searchMatches: 1000,
  searchLineBytes: 2048,
  searchPathBytes: 4096,
  searchRanges: 128,
  searchErrorBytes: 4096,
  discoveryDirectories: 10_000,
  discoverySlice: 2000,
  terminalInitialCols: 80,
  terminalInitialRows: 24,
} as const;

export const taskLimits = {
  // Recheck the chosen wall-clock deadline after system sleep.
  timerCheckMs: 1000,
  outputReadBytes: taskOutputReadBytes,
  diagnosticBytes: 2048,
  pageEntries: 50,
  lateToleranceMs: 5000,
  stopGraceMs: 5000,
} as const;
