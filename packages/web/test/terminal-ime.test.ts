import { createRequire } from "node:module";
import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AuxiliaryInput } from "../src/terminal/auxiliary-input";

// Load the vendor at runtime so the application tsconfig does not recheck xterm's source.
const helperPath = createRequire(import.meta.url).resolve(
  "@xterm/xterm/src/browser/input/CompositionHelper.ts",
);

const { CompositionHelper } = await import(helperPath);

interface CompositionInput {
  compositionstart(): void;
  compositionupdate(event: Pick<CompositionEvent, "data">): void;
  compositionend(): void;
  sendPendingCompositionEdit(): void;
  keydown(event: Pick<KeyboardEvent, "keyCode" | "isComposing">): boolean;
  input(text: string): boolean;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { setTimeout, clearTimeout });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function createInput() {
  const textarea = Object.assign(new EventTarget(), {
    value: "",
    selectionStart: 0,
    selectionEnd: 0,
  });

  const view = { textContent: "", classList: { add() {}, remove() {} } };
  const data: string[] = [];

  function recordInput(text: string): void {
    data.push(text);
  }

  const helper: CompositionInput = new CompositionHelper(
    textarea,
    view,
    { buffer: { isCursorInViewport: false } },
    {},
    { triggerDataEvent: recordInput },
    {},
  );

  return {
    helper,
    textarea,
    recordInput,
    setValue(value: string) {
      textarea.value = value;
      textarea.selectionStart = textarea.selectionEnd = value.length;
    },
    keydown(keyCode: number): boolean {
      return helper.keydown({ keyCode, isComposing: false });
    },
    enter(): void {
      // The terminal sends CR and clears its textarea after the helper accepts Enter.
      expect(helper.keydown({ keyCode: 13, isComposing: false })).toBe(true);
      data.push("\r");
      textarea.value = "";
    },
    bytes() {
      return Buffer.from(data.join("")).toString("hex");
    },
  };
}

const composingKey: Pick<KeyboardEvent, "keyCode" | "isComposing"> = {
  keyCode: 229,
  isComposing: true,
};

function typeHardwareWordWithGboard(): ReturnType<typeof createInput> {
  const input = createInput();

  // Android starts predicting after the first letter. Keypress sends the letters separately.
  let word = "M";

  input.setValue(word);
  input.helper.compositionstart();
  input.helper.compositionupdate({ data: word });
  vi.runAllTimers();

  for (const letter of "OBILE") {
    input.helper.keydown({ keyCode: letter.charCodeAt(0), isComposing: true });
    word += letter;
    input.setValue(word);
    input.helper.compositionupdate({ data: word });
    vi.runAllTimers();
  }

  return input;
}

test.each(["MOBILE", "MOBILE\n"])(
  "Gboard Enter after hardware input sends one newline with %j on the first input event",
  (firstValue: string): void => {
    const input = typeHardwareWordWithGboard();

    input.helper.keydown(composingKey);
    vi.runAllTimers();

    input.helper.compositionupdate({ data: "MOBILE\n" });
    input.setValue(firstValue);
    input.helper.sendPendingCompositionEdit();
    input.setValue("MOBILE\n");
    input.helper.sendPendingCompositionEdit();
    expect(input.bytes()).toBe("0a");

    input.helper.compositionend();
    vi.runAllTimers();

    expect(input.bytes()).toBe("0a");
  },
);

test("rapid Gboard backspaces after hardware input are each sent before Enter", (): void => {
  const input = typeHardwareWordWithGboard();

  for (const word of ["MOBIL", "MOBI"]) {
    input.helper.keydown(composingKey);
    input.helper.compositionupdate({ data: word });
    input.setValue(word);
    input.helper.sendPendingCompositionEdit();
  }

  expect(input.bytes()).toBe("7f7f");

  input.helper.keydown(composingKey);
  input.helper.compositionupdate({ data: "MOBI\n" });
  input.setValue("MOBI\n");
  input.helper.sendPendingCompositionEdit();
  input.helper.compositionend();
  vi.runAllTimers();

  expect(input.bytes()).toBe("7f7f0a");
});

test.each(["timer-before-input", "input-before-timer"])(
  "%s sends committed IME text once",
  (order) => {
    const input = createInput();

    expect(input.keydown(229)).toBe(false);
    if (order === "timer-before-input") {
      vi.runAllTimers();
    }

    input.setValue("你");
    expect(input.helper.input("你")).toBe(true);
    vi.runAllTimers();

    expect(input.bytes()).toBe("e4bda0");
  },
);

test("composition and its pending finalizer retain exclusive ownership of committed text", () => {
  const input = createInput();

  expect(input.keydown(229)).toBe(false);
  input.helper.compositionstart();
  input.setValue("你");
  input.helper.compositionupdate({ data: "你" });
  expect(input.helper.input("你")).toBe(false);
  vi.runAllTimers();
  expect(input.bytes()).toBe("");

  input.helper.compositionend();
  expect(input.helper.input("你")).toBe(false);
  vi.runAllTimers();
  expect(input.bytes()).toBe("e4bda0");
});

test("Enter after an English composition settles a pending 229 without adding DEL", () => {
  const input = createInput();

  input.helper.compositionstart();
  input.setValue("c");
  input.helper.compositionupdate({ data: "c" });
  vi.runAllTimers();
  input.helper.compositionend();
  vi.runAllTimers();
  expect(input.bytes()).toBe("63");

  expect(input.keydown(229)).toBe(false);
  input.enter();
  vi.runAllTimers();

  expect(input.bytes()).toBe("630d");
});

test("an ordinary key settles new IME text before the terminal clears its textarea", () => {
  const input = createInput();

  expect(input.keydown(229)).toBe(false);
  input.setValue("你");
  input.enter();
  vi.runAllTimers();

  expect(input.bytes()).toBe("e4bda00d");
});

test("a real deletion is sent before the following Enter", () => {
  const input = createInput();

  input.setValue("你好");
  expect(input.keydown(229)).toBe(false);
  input.setValue("你");
  input.enter();
  vi.runAllTimers();

  expect(input.bytes()).toBe("7f0d");
});

test("textarea observation still sends deletion when there is no committed input event", () => {
  const input = createInput();

  input.setValue("你好");
  expect(input.keydown(229)).toBe(false);
  input.setValue("你");
  vi.runAllTimers();

  expect(input.bytes()).toBe("7f");
});

test("ordinary keys without a pending observation continue without IME output", () => {
  const input = createInput();

  expect(input.keydown(65)).toBe(true);
  expect(input.keydown(13)).toBe(true);
  vi.runAllTimers();

  expect(input.bytes()).toBe("");
});

test.each([
  { key: "Tab", sequence: "\t" },
  { key: "Escape", sequence: "\x1b" },
])("the phone sends the composing word once before $key", ({ key, sequence }): void => {
  vi.stubGlobal(
    "KeyboardEvent",
    class extends Event {
      readonly keyCode: number = 0;
      readonly isComposing: boolean = false;
    },
  );

  const input = createInput();
  const terminal = new Terminal();

  Object.defineProperties(terminal, {
    element: { value: new EventTarget() },
    textarea: { value: input.textarea },
  });

  terminal.onData(input.recordInput);

  input.textarea.addEventListener("keydown", (event: Event): void => {
    if (event instanceof KeyboardEvent) {
      input.helper.keydown(event);
    }
  });

  const auxiliary = new AuxiliaryInput(terminal, () => {});

  input.textarea.dispatchEvent(new Event("compositionstart"));
  input.helper.compositionstart();
  input.setValue("sta");
  input.helper.compositionupdate({ data: "sta" });
  vi.runAllTimers();
  auxiliary.key(key);
  input.helper.compositionend();
  vi.runAllTimers();

  expect(input.bytes()).toBe(Buffer.from(`sta${sequence}`).toString("hex"));
  auxiliary.dispose();
  terminal.dispose();
});
