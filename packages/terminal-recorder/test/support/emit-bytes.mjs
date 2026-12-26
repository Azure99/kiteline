import { readFileSync, writeFileSync } from "node:fs";

process.stdin.setRawMode(true);

process.stdin.on("data", (keys) => {
  if (keys.toString() === "x") {
    process.stdout.write(readFileSync("output.bin"));
  }
});

writeFileSync("ready", "");
