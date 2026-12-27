import { createInterface } from "node:readline";

const approval = Buffer.from("Approve the changes?").toString("base64");
const inputs = createInterface({ input: process.stdin });

process.stdout.write(
  `\x1b]7501;state=blocked:app=worker:msg=${approval}\x07\x1b]7501;state=blocked:id=child:msg=${approval}\x07\x1b]9;Review the plan\x07`,
);

for await (const line of inputs) {
  if (line === "build") {
    process.stdout.write("\x1b]7501;state=clear\x07\x1b]7501;state=working:app=build\x07");
    process.stdout.write("\x1b]7501;state=done:id=child\x07\x1b]9;Check the build\x07");
    continue;
  }

  if (line === "done") {
    process.stdout.write("\x1b]7501;state=clear\x07\x1b]7501;state=done\x07");
    continue;
  }

  if (line === "notice") {
    process.stdout.write("\x1b]9;Check the result\x07");
    continue;
  }

  if (line === "finish") {
    process.stdout.write("\x1b]9;Read the final report\x07");
    process.exitCode = 7;
    process.stdin.destroy();
    break;
  }

  process.stdout.write("Additional output\n".repeat(100));
}
