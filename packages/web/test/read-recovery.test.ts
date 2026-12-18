import { afterEach, expect, test, vi } from "vitest";
import { api } from "../src/lib/api";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function waitingRead(): {
  events: EventTarget;
  fetch: ReturnType<typeof vi.fn<typeof fetch>>;
  complete(response: Response): void;
} {
  const events = new EventTarget();

  vi.stubGlobal("window", events);
  let complete!: (response: Response) => void;

  const waiting = vi.fn<typeof fetch>(
    (_path, options) =>
      new Promise((resolve, reject) => {
        complete = resolve;

        options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
          once: true,
        });
      }),
  );

  vi.stubGlobal("fetch", waiting);

  return { events, fetch: waiting, complete: (response) => complete(response) };
}

test("an ordinary read keeps its original result when events recover", async () => {
  const { events, fetch, complete } = waitingRead();
  const read = api("/api/tasks");

  events.dispatchEvent(new Event("kiteline:connected"));
  complete(Response.json({ devices: [] }));
  await expect(read).resolves.toEqual({ devices: [] });
  expect(fetch).toHaveBeenCalledOnce();
});

test("long reads keep waiting and writes keep their result semantics when events recover", async () => {
  vi.useFakeTimers();
  const { events, fetch, complete } = waitingRead();
  const settled = vi.fn();
  const waiting = api("/api/tasks");

  void waiting.then(settled, settled);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(settled).not.toHaveBeenCalled();
  events.dispatchEvent(new Event("kiteline:connected"));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(settled).not.toHaveBeenCalled();
  complete(Response.json({ devices: [] }));
  await expect(waiting).resolves.toEqual({ devices: [] });
  let completed: ((response: Response) => void) | undefined;

  fetch.mockImplementation(
    () =>
      new Promise((resolve) => {
        completed = resolve;
      }),
  );

  const write = api("/api/settings", { method: "POST" });

  events.dispatchEvent(new Event("kiteline:connected"));
  await vi.advanceTimersByTimeAsync(30_000);
  completed?.(new Response(JSON.stringify({ saved: true })));
  await expect(write).resolves.toEqual({ saved: true });
});
