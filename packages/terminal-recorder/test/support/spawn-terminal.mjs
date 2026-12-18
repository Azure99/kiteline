import { spawn } from "node:child_process";

const [executable, ...args] = JSON.parse(Buffer.from(process.argv[2], "base64").toString());
const child = spawn(executable, args, { stdio: "inherit" });

child.on("error", (error) => {
  console.error(error);
  process.exitCode = 1;
});

child.on("exit", (code) => {
  process.exitCode = code ?? 1;
});
