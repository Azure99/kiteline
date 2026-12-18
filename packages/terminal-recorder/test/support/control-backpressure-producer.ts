import { appendFileSync, existsSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const directory = process.argv[2];
const totalBytes = Number(process.argv[3]);

if (!directory || !Number.isSafeInteger(totalBytes) || totalBytes <= 0) {
  throw new Error("Expected a directory and a positive output size");
}

const gatePollIntervalMs = 5;
const outputChunkBytes = 8192;
const chunk = Buffer.alloc(outputChunkBytes, "x");

function writeChunk(data: Buffer): void {
  let offset = 0;

  while (offset < data.length) {
    offset += writeSync(1, data, offset, data.length - offset);
  }
}

const progressPath = join(directory, "progress");

writeFileSync(progressPath, "0\n");
while (!existsSync(join(directory, "go"))) {
  await delay(gatePollIntervalMs);
}

for (let written = 0; written < totalBytes; written += chunk.length) {
  writeChunk(chunk.subarray(0, Math.min(chunk.length, totalBytes - written)));
  appendFileSync(progressPath, `${Math.min(written + chunk.length, totalBytes)}\n`);
}

writeFileSync(join(directory, "done"), String(totalBytes));
process.stdin.resume();
