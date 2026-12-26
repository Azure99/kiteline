import { writeFileSync } from "node:fs";

const [file, status, ...args] = process.argv.slice(2);

writeFileSync(file, JSON.stringify({ directory: process.cwd(), args }));
console.log("Work complete");
process.exitCode = Number(status);
