import { randomUUID } from "node:crypto";
import { expect, onTestFinished, test } from "vitest";
import { startObservation, type ObservationFixture } from "./support/observation.js";
import { InputQueue } from "../src/input.js";
import type { TerminalFrame } from "@kiteline/shared/protocol/ipc";
import type { InputPosition, SessionInput } from "@kiteline/shared/protocol";

async function inputs(): Promise<{
  terminal: ObservationFixture;
  errors: TerminalFrame[];
  queue: InputQueue;
  send(input: SessionInput, ifInput?: InputPosition): ReturnType<InputQueue["operation"]>;
  position(): Promise<InputPosition>;
  capacity: number;
}> {
  const terminal = await startObservation();
  const errors: TerminalFrame[] = [];
  const capacity = 256 * 1024;

  const queue = new InputQueue(
    terminal.control,
    terminal.model,
    { terminalInputBytes: capacity },
    (_id, frame) => errors.push(frame),
    (id: string): void => queue.applyInputDecision(id, "start"),
  );

  onTestFinished(() => queue.close());

  const send = (
    input: SessionInput,
    ifInput?: InputPosition,
  ): ReturnType<InputQueue["operation"]> =>
    queue.operation({
      id: randomUUID(),
      type: "session.send",
      input,
      ifInput,
      deadline: Date.now() + 3000,
    });

  const position = async (): Promise<InputPosition> => (await terminal.model.observe({})).input;

  return { terminal, errors, queue, send, position, capacity };
}

test("only bytes delivered to tmux advance input, including keys sent outside the recorder", async () => {
  const { terminal, queue, errors, send, position, capacity } = await inputs();
  const initial = await position();
  const overflow = "x".repeat(capacity + 1);

  queue.input("web", Buffer.from("withdrawn"));
  queue.detach("web");
  queue.input("web", Buffer.from(overflow));

  expect(errors).toMatchObject([
    { type: "input.error", code: "limit_exceeded", outcome: "failed" },
  ]);

  await expect(send({ type: "text", text: overflow })).rejects.toMatchObject({
    code: "limit_exceeded",
  });

  expect(await position()).toEqual(initial);

  queue.input("web", Buffer.from("w"));
  const rejected = { code: "conflict", outcome: "failed" };

  await expect(send({ type: "key", key: "Enter" }, initial)).rejects.toMatchObject(rejected);
  const afterWeb = await position();

  expect(afterWeb.inputSeq).toBe(1);

  await terminal.sendKey();

  await expect(send({ type: "paste", text: "wrong", enter: true }, afterWeb)).rejects.toMatchObject(
    rejected,
  );

  expect((await position()).inputSeq).toBe(2);

  await expect(
    send({ type: "text", text: "wrong" }, { epoch: "previous", inputSeq: 2 }),
  ).rejects.toMatchObject(rejected);

  await expect.poll(terminal.received).toBe("wz");
});

test("competing senders receive their own sequence or a definitive refusal without partial input", async () => {
  const { terminal, send, position } = await inputs();
  const initial = await position();
  const first = send({ type: "text", text: "a" }, initial);
  const other = send({ type: "text", text: "wrong", enter: true }, initial);
  const second = send({ type: "text", text: "b" });

  await expect(other).rejects.toMatchObject({ code: "conflict", outcome: "failed" });
  expect(await first).toMatchObject({ input: { inputSeq: 1 } });
  expect(await second).toMatchObject({ input: { inputSeq: 2 } });
  const current = await position();

  const draft: SessionInput = { type: "paste", text: "draft", requireBracketed: true, enter: true };

  await expect(send(draft, current)).rejects.toMatchObject({
    code: "unsupported",
    outcome: "failed",
  });

  expect(await position()).toEqual(current);
  await terminal.write("\x1b[?2004h");
  await expect(send(draft, current)).resolves.toMatchObject({ input: { inputSeq: 3 } });
  await expect.poll(terminal.received).toBe("ab\x1b[200~draft\x1b[201~\r");
});

test("one full-size paste arrives with a single Enter after the closing bracket", async (): Promise<void> => {
  const { terminal, send, position, capacity } = await inputs();
  const before = await position();
  const text = "x".repeat(capacity - 1);
  const paste: SessionInput = { type: "paste", text, enter: true, requireBracketed: true };
  const after = { epoch: before.epoch, inputSeq: before.inputSeq + 1 };

  await expect(send(paste, before)).rejects.toMatchObject({
    code: "unsupported",
    outcome: "failed",
  });

  await terminal.write("\x1b[?2004h");
  await expect(send(paste, before)).resolves.toMatchObject({ input: after });
  await expect(send(paste, before)).rejects.toMatchObject({ code: "conflict", outcome: "failed" });

  // A Windows console can take nine seconds to drain a paste after tmux accepts it.
  await expect.poll(terminal.received, { timeout: 20000 }).toBe("\x1b[200~" + text + "\x1b[201~\r");
  expect(await position()).toEqual(after);
}, 30000);

test("tmux input disabled refuses the entire paste without advancing the position", async () => {
  const { terminal, send, position } = await inputs();
  const before = await position();

  await terminal.control.command("select-pane -d");

  await expect(
    send({ type: "paste", text: "rejected", enter: true }, before),
  ).rejects.toMatchObject({
    code: "unsupported",
    outcome: "failed",
    message: "Terminal input is disabled",
  });

  expect(await position()).toEqual(before);
});

test("tmux rejects stale and malformed input and keeps input out of its message log", async (): Promise<void> => {
  const { terminal, send, position } = await inputs();
  const before = await position();
  const rejectedBase64 = Buffer.from("REJECTED").toString("base64");
  const acceptedText = "accepted";
  const control = terminal.control;

  await expect(
    control.command(`paste-buffer -G previous -e -A ${rejectedBase64}`),
  ).resolves.toEqual(["refused conflict"]);

  await expect(
    control.command(`paste-buffer -G ${control.epoch} -e -A ${rejectedBase64}!`),
  ).rejects.toMatchObject({ code: "command_failed" });

  expect(await position()).toEqual(before);
  await send({ type: "text", text: acceptedText }, before);
  await expect.poll(terminal.received).toBe(acceptedText);

  const messages = (await control.command("show-messages")).join("\n");

  expect(messages).not.toContain(rejectedBase64);
  expect(messages).not.toContain(Buffer.from(acceptedText).toString("base64"));
});
