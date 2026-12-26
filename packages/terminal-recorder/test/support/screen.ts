import headless from "@xterm/headless";

export async function renderTerminalCells(
  output: string,
  { cols, rows }: { cols: number; rows: number },
): Promise<string> {
  const display = new headless.Terminal({ cols, rows });

  try {
    await new Promise<void>((resolve) => display.write(output, resolve));

    const buffer = display.buffer.active;

    // Windows can redraw a full row with CRLF. Keep padding so only adjacent cells match.
    let cells = "";

    for (let row = 0; row < rows; row++) {
      cells += buffer.getLine(buffer.baseY + row)!.translateToString();
    }

    return cells;
  } finally {
    display.dispose();
  }
}
