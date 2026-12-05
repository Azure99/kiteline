import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [kind, directoryPath, extra] = process.argv.slice(2);
if (!directoryPath || extra || !["agent", "cli"].includes(kind))
  throw new Error("Usage: node scripts/verify-modules.mjs agent|cli DIRECTORY");
const directory = resolve(directoryPath);
const entries =
  kind === "agent" ? ["agent/dist/main.js", "cli/dist/main.js"] : ["cli/dist/main.js"];
const network = pathToFileURL(join(directory, "shared/dist/node/network.js"));

for (const entry of [...entries.map((file) => pathToFileURL(join(directory, file))), network]) {
  const source = readFileSync(entry, "utf8");
  const targets = Array.from(
    source.matchAll(/\bimport\s*\(\s*(["'])(\.\/[^"'`\\]+\.js|undici)\1\s*\)/g),
    (match) => match[2],
  );
  const count = source.match(/\bimport\s*\(/g)?.length ?? 0;
  assert.equal(
    targets.length,
    count,
    `${entry.href}: every import( must name ./*.js or undici as a string literal (comments count too)`,
  );
  for (const target of targets) if (target !== "undici") await import(new URL(target, entry));
}

const undici = await import(pathToFileURL(createRequire(network).resolve("undici")));
for (const name of ["Agent", "Pool", "ProxyAgent"])
  assert(Object.hasOwn(undici, name), `undici has no export ${name}`);
