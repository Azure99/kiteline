import { assert, expect, onTestFinished, test } from "vitest";
import {
  Terminal,
  type IBuffer,
  type IBufferCell,
  type IBufferLine,
  type ILink,
  type ILinkProvider,
} from "@xterm/xterm";
import {
  adaptTerminalProfile,
  initializeTerminalUnicode,
  terminalOptions,
} from "@kiteline/shared/terminal";
import { prepareReplay, type Snapshot } from "../../terminal-recorder/src/capture.js";
import {
  startObservation,
  type ObservationFixture,
} from "../../terminal-recorder/test/support/observation.js";
import { terminalFileLinks } from "../src/terminal/file-links";
import recordings from "./terminal-output.json";

// PTY output from isolated Linux test directories, TERM=tmux-256color, PS1='$ '.
// Replay only the output. The recorded keystrokes describe how to reproduce it.
interface Recording {
  program: string;
  cols: number;
  rows: number;
  steps: {
    input?: string;
    cols?: number;
    output: string;
    contains?: string;
    link?: { row: number; path: string };
  }[];
}

const historyLines: number = 100;

function openTerminal(cols: number, rows: number): Terminal {
  const terminal: Terminal = new Terminal({ ...terminalOptions(historyLines), cols, rows });

  initializeTerminalUnicode(terminal);
  adaptTerminalProfile(terminal);
  onTestFinished((): void => terminal.dispose());

  return terminal;
}

function paint(terminal: Terminal, output: Uint8Array): Promise<void> {
  return new Promise<void>((resolve: () => void): void => terminal.write(output, resolve));
}

interface PrintedCell {
  chars: string;
  width: number;
  foreground: number;
  foregroundMode: number;
  background: number;
  backgroundMode: number;
  bold: number;
  inverse: number;
}

function readCells(line: IBufferLine): PrintedCell[] {
  return Array.from({ length: line.length }, (_, column: number): PrintedCell => {
    const cell: IBufferCell | undefined = line.getCell(column);

    assert.isDefined(cell);

    return {
      chars: cell.getChars(),
      width: cell.getWidth(),
      foreground: cell.getFgColor(),
      foregroundMode: cell.getFgColorMode(),
      background: cell.getBgColor(),
      backgroundMode: cell.getBgColorMode(),
      bold: cell.isBold(),
      inverse: cell.isInverse(),
    };
  });
}

function compareScreen(continuous: Terminal, reconnected: Terminal): void {
  const expected: IBuffer = continuous.buffer.active;
  const actual: IBuffer = reconnected.buffer.active;

  expect(actual.type).toBe(expected.type);
  expect(actual.cursorX).toBe(expected.cursorX);
  expect(actual.cursorY).toBe(expected.cursorY);
  expect(reconnected.modes).toEqual(continuous.modes);
  expect(actual.length).toBe(expected.length);

  for (let row: number = 0; row < expected.length; row++) {
    const expectedLine: IBufferLine | undefined = expected.getLine(row);
    const actualLine: IBufferLine | undefined = actual.getLine(row);

    assert.isDefined(expectedLine);
    assert.isDefined(actualLine);
    expect(readCells(actualLine), `row ${row + 1}`).toEqual(readCells(expectedLine));
  }
}

function readFileLinks(terminal: Terminal, row: number): Promise<string[]> {
  const provider: ILinkProvider = terminalFileLinks(
    terminal,
    "/work/app",
    (): void => {},
    (): void => {},
    (): void => {},
  );

  return new Promise<string[]>((resolve: (links: string[]) => void): void => {
    provider.provideLinks(row, (links: ILink[] | undefined): void => {
      resolve(links?.map((link: ILink): string => link.text) ?? []);
    });
  });
}

test.each(recordings)(
  "reconnect matches the web terminal when $program",
  async (recording: Recording): Promise<void> => {
    const { cols, rows }: Recording = recording;

    const { model, write, resizePane }: ObservationFixture = await startObservation({
      output: "literal",
      cols,
      rows,
      historyLines,
    });

    const continuous: Terminal = openTerminal(cols, rows);
    let reconnected: Terminal | undefined;

    for (const step of recording.steps) {
      if (step.cols !== undefined) {
        await resizePane(step.cols, rows);
        continuous.resize(step.cols, rows);
        reconnected = undefined;
      }

      const output: Buffer = Buffer.from(step.output);

      await write(output);
      await paint(continuous, output);

      if (reconnected) {
        await paint(reconnected, output);
        compareScreen(continuous, reconnected);
      }

      const replay: Snapshot = await model.captureForDisplay(
        "retained",
        (lines: string[]): Promise<Snapshot> => prepareReplay(lines, historyLines),
      );

      reconnected = openTerminal(replay.cols, replay.rows);

      await paint(reconnected, replay.data);

      if (step.link) {
        expect(await readFileLinks(continuous, step.link.row)).toEqual([step.link.path]);
        expect(await readFileLinks(reconnected, step.link.row)).toEqual([step.link.path]);
      }

      if (step.contains) {
        const buffer: IBuffer = reconnected.buffer.active;
        const lines: string[] = [];

        for (let row: number = 0; row < buffer.length; row++) {
          const line: IBufferLine | undefined = buffer.getLine(row);

          assert.isDefined(line);
          lines.push(line.translateToString());
        }

        expect(lines.join("\n")).toContain(step.contains);
      }

      compareScreen(continuous, reconnected);
    }
  },
);
