import { AppError, integer, record, string } from "./validation.js";
import { limits } from "./limits.js";
import { programStates, type ProgramState, type ProgramStatusRecord } from "./program-status.js";
import type { KitelineError, TerminalActivity } from "./index.js";

export const defaultTerminalOperationTimeoutMs = 5_000;
export const defaultTerminalWaitTimeoutMs = 1_000;
export const defaultTerminalQuietMs = 300;
export const maxTerminalTimeoutMs = 10_000;
export const maxTerminalQuietMs = 10_000;
export const terminalEndedResultBytes = 512 * 1024;

export interface TerminalPosition {
  epoch: string;
  seq: number;
}
export interface ScreenOptions {
  tail?: number;
  attrs?: boolean;
}
export interface InputPosition {
  epoch: string;
  inputSeq: number;
}
export type TerminalColor = { palette: number } | { rgb: string };
export interface CellStyle {
  fg?: TerminalColor;
  bg?: TerminalColor;
  bold?: true;
  dim?: true;
  italic?: true;
  underline?: true;
  inverse?: true;
  invisible?: true;
  blink?: true;
  strikethrough?: true;
  overline?: true;
}
export interface ScreenLine {
  text: string;
  wrapped: boolean;
  attrs?: (CellStyle & { start: number; end: number })[];
}
export interface TerminalScreen {
  position: TerminalPosition;
  input: InputPosition;
  cols: number;
  rows: number;
  active: "normal" | "alternate";
  cursor: { x: number; y: number; visible: boolean };
  screen: ScreenLine[];
  screenOmitted?: number;
  tail?: { buffer: "normal"; omitted: number; lines: ScreenLine[] };
  synchronizedOutput: boolean;
  programStatus: ProgramStatusRecord[];
}
export interface TerminalEndedResult extends TerminalActivity {
  reason: "ended";
  exitCode: number | null;
  explicit: boolean;
  snapshot?: TerminalScreen;
  snapshotError?: KitelineError;
}
export type SnapshotResult = (TerminalScreen & { reason: "full" }) | TerminalEndedResult;
export const terminalKeys = [
  "Enter",
  "Escape",
  "CtrlC",
  "Tab",
  "Up",
  "Down",
  "PageUp",
  "PageDown",
] as const;
export type SessionInput =
  | { type: "paste"; text: string; enter?: boolean; requireBracketed?: boolean }
  | { type: "text"; text: string; enter?: boolean }
  | {
      type: "key";
      key: (typeof terminalKeys)[number];
    };
export interface ObservedProgramStatusRecord extends ProgramStatusRecord {
  appearanceSeq: number;
}
export interface StateWait {
  mode: "state";
  states: ProgramState[];
  after?: TerminalPosition;
}
export type ScreenWait = ScreenOptions &
  ({ mode: "quiet"; quietMs: number } | { mode: "change"; after: TerminalPosition } | StateWait);
export type ScreenWaitDecision =
  | { reason: "quiet" | "changed" | "reset" | "timeout" }
  | { reason: "matched"; record: ObservedProgramStatusRecord }
  | { reason: "gap"; retainedAfter: TerminalPosition };
export type ScreenWaitResult =
  | (ScreenWaitDecision & { snapshot: TerminalScreen })
  | TerminalEndedResult;
export type TerminalOperation =
  | { type: "session.send"; input: SessionInput; ifInput?: InputPosition; deadline: number }
  | { type: "session.resize"; cols: number; rows: number; deadline: number };

function parseEpoch(value: unknown) {
  return string(value, "epoch", 128);
}

export function parseTerminalPosition(value: unknown): TerminalPosition {
  const position = record(value);

  return {
    epoch: parseEpoch(position.epoch),
    seq: integer(position.seq, "seq", 0, Number.MAX_SAFE_INTEGER),
  };
}

export function parseInputPosition(value: unknown): InputPosition {
  const position = record(value);

  return {
    epoch: parseEpoch(position.epoch),
    inputSeq: integer(position.inputSeq, "inputSeq", 0, Number.MAX_SAFE_INTEGER),
  };
}

export function parseTerminalTail(value: unknown, name = "tail") {
  return integer(
    value,
    `${name}: expected an integer from 0 to ${limits.terminalHistoryLines} lines`,
    0,
    limits.terminalHistoryLines,
  );
}

function optionalBoolean(value: unknown, name: string) {
  if (value === undefined || typeof value === "boolean") {
    return value;
  }

  throw new AppError("invalid_argument", `Invalid ${name}`);
}

export function parseScreenOptions(params: Record<string, unknown>): ScreenOptions {
  return {
    tail: params.tail === undefined ? undefined : parseTerminalTail(params.tail),
    attrs: optionalBoolean(params.attrs, "attrs"),
  };
}

export function parseTerminalKey(value: unknown): (typeof terminalKeys)[number] {
  const key = terminalKeys.find((key) => key === value);

  if (key === undefined) {
    throw new AppError("invalid_argument", `Key must be one of: ${terminalKeys.join(", ")}`);
  }

  return key;
}

export function parseSessionInput(value: unknown): SessionInput {
  const input = record(value);

  if (input.type === "text" || input.type === "paste") {
    if (typeof input.text !== "string") {
      throw new AppError("invalid_argument", "Input text must be a string");
    }

    const enter = optionalBoolean(input.enter, "enter");

    if (input.type === "paste") {
      return {
        type: input.type,
        text: input.text,
        enter,
        requireBracketed: optionalBoolean(input.requireBracketed, "requireBracketed"),
      };
    }

    return { type: input.type, text: input.text, enter };
  }

  if (input.type === "key") {
    return { type: "key", key: parseTerminalKey(input.key) };
  }

  throw new AppError("invalid_argument", "Input must be text, paste, or a supported named key");
}

export function parseTerminalWaitMode(value: unknown): "quiet" | "change" {
  if (value === "quiet" || value === "change") {
    return value;
  }

  throw new AppError("invalid_argument", "Wait mode must be quiet or change");
}

export function parseTerminalQuietMs(value: unknown) {
  return integer(
    value,
    `quietMs: expected an integer from 1 to ${maxTerminalQuietMs} ms`,
    1,
    maxTerminalQuietMs,
  );
}

export function parseTerminalTimeoutMs(value: unknown) {
  return integer(
    value,
    `timeoutMs: expected an integer from 1 to ${maxTerminalTimeoutMs} ms`,
    1,
    maxTerminalTimeoutMs,
  );
}

export function parseProgramStates(value: unknown): ProgramState[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((state) => !programStates.includes(state as ProgramState))
  ) {
    throw new AppError(
      "invalid_argument",
      `states must be a nonempty array of: ${programStates.join(", ")}`,
    );
  }

  return [...new Set(value as ProgramState[])];
}

export function parseScreenWait(params: Record<string, unknown>): ScreenWait {
  const options = parseScreenOptions(params);

  if (params.mode === "state") {
    return {
      ...options,
      mode: "state",
      states: parseProgramStates(params.states),
      after: params.after === undefined ? undefined : parseTerminalPosition(params.after),
    };
  }

  const mode = parseTerminalWaitMode(params.mode === undefined ? "quiet" : params.mode);

  if (mode === "quiet") {
    return {
      ...options,
      mode,
      quietMs: parseTerminalQuietMs(params.quietMs ?? defaultTerminalQuietMs),
    };
  }

  return { ...options, mode, after: parseTerminalPosition(params.after) };
}

export function parseTerminalCols(value: unknown) {
  return integer(
    value,
    `cols: expected an integer from 1 to ${limits.terminalMaxCols}`,
    1,
    limits.terminalMaxCols,
  );
}

export function parseTerminalRows(value: unknown) {
  return integer(
    value,
    `rows: expected an integer from 1 to ${limits.terminalMaxRows}`,
    1,
    limits.terminalMaxRows,
  );
}
