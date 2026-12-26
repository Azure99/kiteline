import type { Readable } from "node:stream";
import { vi } from "vitest";
import * as stdio from "@kiteline/shared/protocol/stdio";

export async function startWithControlOutput<T>(
  start: () => Promise<T>,
): Promise<{ result: T; output: Readable }> {
  const readLines = stdio.readLines;
  let captured: Readable | undefined;

  const reader = vi.spyOn(stdio, "readLines").mockImplementationOnce((output, onLine, onError) => {
    captured = output;

    return readLines(output, onLine, onError);
  });

  try {
    const result = await start();

    if (!captured) {
      throw new Error("The control client did not start reading its output");
    }

    return { result, output: captured };
  } finally {
    reader.mockRestore();
  }
}
