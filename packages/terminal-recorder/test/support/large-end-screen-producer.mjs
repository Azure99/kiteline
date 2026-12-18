import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const { marker, naturalExitCode, exitGate, cols, rows } = JSON.parse(process.argv[2]);
const paletteColorCount = 256;
const gatePollIntervalMs = 10;
const keepAliveIntervalMs = 60000;

let row = "";

for (let column = 0; column < cols; column++) {
  row += `\x1b[38;5;${column % paletteColorCount}mX`;
}

process.stdout.write((row + "\r\n").repeat(rows) + marker);

if (naturalExitCode === null) {
  setInterval(() => {}, keepAliveIntervalMs);
} else {
  while (!existsSync(exitGate)) {
    await delay(gatePollIntervalMs);
  }

  process.exit(naturalExitCode);
}
