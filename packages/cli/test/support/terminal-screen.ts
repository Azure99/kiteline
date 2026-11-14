import type { TerminalScreen } from "@kiteline/shared/protocol";

export function terminalScreen(
  seq: number,
  overrides: Partial<TerminalScreen> = {},
): TerminalScreen {
  return {
    position: { epoch: "e", seq, tail: null, attrs: false },
    input: { epoch: "e", inputSeq: 0 },
    cols: 80,
    rows: 24,
    active: "normal",
    cursor: { x: 0, y: 0, visible: true },
    historyGap: false,
    synchronizedOutput: false,
    programStatus: [],
    screen: [],
    ...overrides,
  };
}
