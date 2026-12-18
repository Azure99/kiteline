import { createNodeCommand, powershellPath } from "./test-support/terminal.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [kind, directoryPath, extra] = process.argv.slice(2);

if (!directoryPath || extra || !["agent", "cli"].includes(kind)) {
  throw new Error("Usage: node scripts/verify-modules.mjs agent|cli DIRECTORY");
}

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

  for (const target of targets) {
    if (target !== "undici") {
      await import(new URL(target, entry));
    }
  }
}

const undici = await import(pathToFileURL(createRequire(network).resolve("undici")));

for (const name of ["Agent", "Pool", "ProxyAgent"]) {
  assert(Object.hasOwn(undici, name), `undici has no export ${name}`);
}

async function verifyTerminal() {
  const { Agent } = await import(pathToFileURL(join(directory, "agent/dist/agent.js")));

  const { defaultAgentLimits } = await import(
    pathToFileURL(join(directory, "agent/dist/config.js"))
  );

  const quotes = await import(pathToFileURL(join(directory, "shared/dist/template.js")));
  const nodeCommand = createNodeCommand(quotes, { finishShell: true });

  const root = await mkdtemp(
    join(process.platform === "win32" ? tmpdir() : "/var/tmp", "kt-package-"),
  );

  let agent;

  try {
    const runDir = join(root, "run");

    await mkdir(runDir);

    agent = new Agent(
      {
        dataDir: root,
        runDir,
        shell: process.platform === "win32" ? powershellPath() : "/bin/sh",
        limits: { ...defaultAgentLimits },
      },
      { deviceId: "package-smoke", deviceToken: "local", server: "http://localhost" },
    );

    const workspace = await agent.metadata.add(root);
    const marker = "KITELINE_PACKAGE_TERMINAL";
    const replyFile = join(root, "reply");

    const program =
      `process.stdin.setRawMode(true); let reply = '';` +
      `process.stdin.on('data', data => { reply += data; require('node:fs').writeFileSync(${JSON.stringify(replyFile)}, reply); });` +
      `process.stdout.write('\\x1b]7501;?\\x1b\\\\' + ${JSON.stringify(marker)});`;

    const command = nodeCommand(program);

    const shortcut = await agent.metadata.putShortcut({
      name: "Package smoke",
      icon: "terminal",
      command,
    });

    const session = await agent.sessions.create(
      { workspaceId: workspace.id, shortcutId: shortcut.id },
      new AbortController().signal,
    );

    assert.equal(session.webStatus, "available");

    const expectedReply =
      "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\";

    const deadline = Date.now() + 10000;

    while (true) {
      let reply;

      try {
        reply = await readFile(replyFile, "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") {
          throw error;
        }
      }

      if (reply === expectedReply) {
        const snapshot = await agent.sessions.snapshot({
          workspaceId: workspace.id,
          sessionId: session.id,
        });

        if (snapshot.screen.some((line) => line.text.includes(marker))) {
          break;
        }
      }

      assert.ok(
        Date.now() < deadline,
        `Terminal program status reply or output is missing; reply: ${JSON.stringify(reply)}`,
      );

      await delay(20);
    }

    await agent.sessions.end({ sessionId: session.id });
    assert.equal(agent.sessions.list().sessions.length, 0);
  } finally {
    try {
      await agent?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}

if (kind === "agent") {
  await verifyTerminal();
}
