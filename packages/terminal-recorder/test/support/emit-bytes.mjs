import {
  appendFileSync,
  existsSync,
  readFileSync,
  unlinkSync,
  watch,
  writeFileSync,
} from "node:fs";

process.stdin.setRawMode(true);
process.stdin.on("data", (keys) => appendFileSync("received", keys));

watch(".", (_event, name) => {
  if (name !== "output.bin" || !existsSync("output.bin")) {
    return;
  }

  const data = readFileSync("output.bin");

  unlinkSync("output.bin");
  process.stdout.write(data);
});

writeFileSync("received", "");
writeFileSync("ready", "");
