import { writeFileSync } from "node:fs";
import { join } from "node:path";

const [directory, buffer] = process.argv.slice(2);
const report = "\x1b]7501;state=blocked:kind=question\x1b\\";

if (buffer === "alternate") {
  process.stdout.write("\x1b[?1049h");
}

process.stdout.write("\x1b[2J\x1b[HBEFORE\x1b[2;3H");
process.on("SIGWINCH", () => {});
process.stdin.setRawMode(true);
process.stdin.resume();

process.stdin.on("data", (data) => {
  for (const key of data.toString()) {
    if (key === "o") {
      process.stdout.write("\x1b[4;7HAFTER");
    }

    if (key === "t") {
      process.stdout.write("TAIL" + report);
    }

    if (key === "r") {
      process.stdout.write(report);
    }

    if (key === "x") {
      process.stdout.write("X");
    }

    if (key === "q") {
      process.exit(23);
    }
  }
});

writeFileSync(join(directory, "ready"), String(process.pid));
