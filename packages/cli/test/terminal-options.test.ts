import { expect, test } from "vitest";
import { readFile } from "node:fs/promises";
import { help, parse } from "@kiteline/shared/node/cli";

test.each([
  { args: ["--state", "done"], timeoutMs: 60000 },
  { args: ["--contains", "ready"], timeoutMs: 60000 },
  { args: ["--mode", "quiet"], timeoutMs: undefined },
  { args: ["--mode", "change", "--after", "e:1"], timeoutMs: undefined },
])("wait $args keeps its mode's timeout default", ({ args, timeoutMs }) => {
  expect(parse(["terminal", "wait", ...args])).toMatchObject({ params: { timeoutMs } });
});

test("contains is a client observation with a long total budget", () => {
  expect(parse(["terminal", "wait", "--contains", "ready", "--timeout-ms", "30001"])).toMatchObject(
    {
      command: "terminal wait",
      params: { mode: "contains", contains: "ready", timeoutMs: 30001 },
    },
  );

  for (const args of [
    ["--mode", "quiet"],
    ["--quiet-ms", "10"],
    ["--after", "e:1"],
    ["--timeout-ms", "0"],
  ]) {
    expect(() => parse(["terminal", "wait", "--contains", "ready", ...args])).toThrow();
  }

  expect(parse(["terminal", "wait", "--timeout-ms", "30001"])).toMatchObject({
    params: { mode: "exit", timeoutMs: 30001 },
  });
});

test.each(["snapshot", "wait"])(
  "local %s help replaces remote targets with local identity rules",
  (command) => {
    const text = help(`terminal ${command}`, "local");

    expect(text).toContain("Use --workspace W --session S.");
    expect(text).toContain("Workspace defaults to KITELINE_WORKSPACE_ID.");
    expect(text).not.toContain("Use --device D");
    expect(text).not.toContain(".kiteline.json");
    expect(text).toContain("recording_unavailable");
  },
);

test("state waits accept multiple states, optional after and exact root selection", () => {
  expect(
    parse(["terminal", "wait", "--state", "done,blocked,error,done", "--timeout-ms", "20001"]),
  ).toMatchObject({
    params: {
      mode: "state",
      states: ["done", "blocked", "error"],
      after: undefined,
      timeoutMs: 20001,
    },
  });

  for (const args of [
    ["--state", ""],
    ["--state", "clear"],
    ["--state", "done", "--mode", "quiet"],
    ["--state", "done", "--contains", "ready"],
    ["--state", "done", "--quiet-ms", "10"],
    ["--state", "done", "--state", "error"],
  ]) {
    expect(() => parse(["terminal", "wait", ...args])).toThrow();
  }
});

test.each([
  "terminal end",
  "terminal attach",
  "terminal snapshot",
  "terminal send",
  "terminal wait",
  "terminal resize",
  "terminal recover",
  "web url",
])("remote %s help explains how to select the session", (command) => {
  const text = help(command, "remote");

  expect(text).toContain("Use --device D --workspace W --session S");
  expect(text).toContain("defaults in cwd .kiteline.json.");
  expect(text).toContain("Full IDs come from targets and terminal list.");
});

test("shared command and guide surface is an intentional baseline", async () => {
  const { commands, guide, cliEntries } = await import("@kiteline/shared/node/cli");

  const availableHelp = (entry: "local" | "remote") =>
    Object.fromEntries(
      commands
        .filter((definition) => definition.transports.includes(entry))
        .map((definition) => [definition.name, help(definition.name, entry)]),
    );

  expect({
    localCommands: availableHelp("local"),
    remoteCommands: availableHelp("remote"),
    // Maintenance syntax differs by platform; the shared command surface stays the same.
    local: help("", "local").replace(cliEntries.local.footer, ""),
    remote: help(),
    guide: guide(),
  }).toMatchSnapshot();
});

test("run rejects JSON while structured management commands retain it", () => {
  expect(() => parse(["run", "--json"], "local")).toThrow("run does not accept --json");
  expect(help("run", "local")).toContain("--json is not supported");
  expect(help("run", "local")).not.toContain("Use --json for structured results");
  for (const command of ["check", "doctor", "guide", "targets"]) {
    expect(parse([command, "--json"], "local")).toMatchObject({ command, json: true });
  }
});

test("transport command boundaries reject unavailable commands", () => {
  for (const args of [
    ["terminal", "resize"],
    ["terminal", "recover"],
    ["terminal", "attach"],
    ["auth", "status"],
    ["files", "download", "x", "--output", "x"],
  ]) {
    expect(() => parse(args, "local")).toThrow();
  }

  expect(() => parse(["workspace", "add", "/existing"])).toThrow();
  expect(() => parse(["workspace", "remove", "--workspace", "w"])).toThrow();
  expect(() => parse(["terminal", "create", "--command", "x", "--shortcut", "s"])).toThrow();

  expect(parse(["terminal", "create", "--command", "printf '$x'\nexit 7", "--wait"])).toMatchObject(
    { params: { command: "printf '$x'\nexit 7" }, wait: true },
  );
});

test("both entries share explicit session validation before target defaults", () => {
  for (const entry of ["local", "remote"] as const) {
    for (const command of ["send", "end"]) {
      const args = ["terminal", command];

      if (command === "send") {
        args.push("--text", "x");
      }

      expect(() => parse(args, entry)).toThrow("requires an explicit --session");

      if (entry === "local") {
        expect(() => parse([...args, "--session", "chosen"], entry)).toThrow(
          "requires an explicit --workspace",
        );

        expect(help(`terminal ${command}`, entry)).toContain(
          "Requires explicit --workspace W --session S.",
        );

        args.push("--workspace", "project");
      }

      expect(parse([...args, "--session", "chosen"], entry)).toMatchObject({
        target: { kind: "session", session: "chosen" },
      });
    }
  }
});

test("the workflow guide and both user guides keep the same terminal recovery commands", async () => {
  const { guide } = await import("@kiteline/shared/node/cli");
  const workflow = guide();

  for (const path of ["docs/guide/usage.md", "docs/guide/usage.en.md"]) {
    const document = await readFile(path, "utf8");

    const blocks = [...document.matchAll(/```(?:sh|powershell)\n([\s\S]*?)\n```/g)]
      .map((match) => match[1])
      .filter((block): block is string => block !== undefined && block.includes("[?1049l"));

    expect(blocks).toHaveLength(2);
    for (const block of blocks) {
      expect(workflow).toContain(
        block
          .split("\n")
          .map((line) => `    ${line}`)
          .join("\n"),
      );
    }
  }
});

test("local creation requires only an explicit workspace", () => {
  expect(() => parse(["terminal", "create"], "local")).toThrow("requires an explicit --workspace");

  expect(parse(["terminal", "create", "--workspace", "project"], "local")).toMatchObject({
    target: { kind: "workspace", workspace: "project" },
  });
});
