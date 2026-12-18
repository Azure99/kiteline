import { expect, test } from "vitest";
import { paneOperation, TerminalActivations } from "../src/terminal/terminal-activation";

const x = { deviceId: "d", workspaceId: "w", sessionId: "x" };
const y = { ...x, sessionId: "y" };

test("trusted pane operations include touch, wheel and modifier keys", () => {
  for (const pointerType of ["mouse", "pen", "touch"]) {
    const event = { type: "pointerdown", pointerType, isTrusted: true };

    expect(paneOperation(event)).toBe("select");
  }

  for (const key of ["a", "Control", "Alt", "Shift", "Meta", "AltGraph"]) {
    const event = { type: "keydown", key, isTrusted: true };

    expect(paneOperation(event)).toBe("select");
  }

  expect(paneOperation({ type: "wheel", isTrusted: true })).toBe("preserve-selection");
  for (const type of ["pointerdown", "keydown", "wheel", "focus", "click"]) {
    expect(paneOperation({ type, isTrusted: false })).toBeUndefined();
  }

  expect(paneOperation({ type: "focus", isTrusted: true })).toBeUndefined();
});

test("each complete terminal target gets a first operation, even without a retained notice", () => {
  const activations = new TerminalActivations();
  const targets = [x, y, { ...x, workspaceId: "other" }, { ...x, deviceId: "other" }];

  for (const target of targets) {
    expect(activations.claim(target, undefined, true)).toBe(true);
    expect(activations.claim(target, undefined, true)).toBe(false);
  }

  // Leaving this workspace does not start another page visibility period.
  expect(activations.claim(x, undefined, true)).toBe(false);
});

test("operations request each known notice once while explicit selections always send", () => {
  const activations = new TerminalActivations();

  expect(activations.claim(x, "a", false)).toBe(true);
  for (let input = 0; input < 20; input++) {
    expect(activations.claim(x, "a", true)).toBe(false);
  }

  expect(activations.claim(x, undefined, true)).toBe(false);
  expect(activations.claim(x, "b", true)).toBe(true);
  expect(activations.claim(x, "b", true)).toBe(false);
  expect(activations.claim(x, "a", true)).toBe(false);
  expect(activations.claim(x, "a", false)).toBe(true);
  expect(activations.claim(x, "a", false)).toBe(true);
  activations.hide();
  expect(activations.claim(x, "a", true)).toBe(true);
  expect(activations.claim(x, "a", true)).toBe(false);
  expect(activations.claim(y, undefined, true)).toBe(true);
});

test("a request that could not reach the server can be sent again after recovery", () => {
  const activations = new TerminalActivations();

  expect(activations.claim(x, "notice", true)).toBe(true);
  activations.retry(x);
  expect(activations.claim(x, "notice", true)).toBe(true);
  expect(activations.claim(x, "notice", true)).toBe(false);
});
