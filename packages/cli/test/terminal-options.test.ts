import { expect, test } from "vitest";
import { help, parse } from "../src/options.js";

test.each([
  { args: ["--contains", "ready"], timeoutMs: 10000 },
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
  ])
    expect(() => parse(["terminal", "wait", "--contains", "ready", ...args])).toThrow();
  expect(() => parse(["terminal", "wait", "--timeout-ms", "30001"])).toThrow();
});

test.each(["snapshot", "send", "wait"])(
  "local %s help replaces remote targets with local identity rules",
  (command) => {
    const text = help(`terminal ${command}`, "local");
    expect(text).toContain("Use --workspace W --session S.");
    expect(text).toContain("Workspace defaults to KITELINE_WORKSPACE_ID.");
    expect(text).not.toContain("Use --device D");
    expect(text).not.toContain(".kiteline.json");
    expect(text).toContain("recording_unavailable requires remote kiteline terminal recover");
    expect(text).toContain(
      command === "send"
        ? "send requires explicit --session; KITELINE_SESSION_ID is never a send target."
        : "Session defaults to KITELINE_SESSION_ID.",
    );
  },
);
