import type { TaskOutput } from "@kiteline/shared/protocol";

// Task output is read without a terminal, so control sequences from programs that force colour
// (or send terminal notifications) would show as stray characters. Only text is kept for display.
const complete =
  // eslint-disable-next-line no-control-regex
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]?|[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g;

// eslint-disable-next-line no-control-regex
const incomplete = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b\n]*\x1b?|[ -/]*)$/;

/**
 * Removes terminal control sequences from one output piece. A sequence split across pieces is
 * returned as `carry` and must be prepended to the next piece of the same stream. The final read
 * releases any incomplete tail through the same control-sequence cleanup.
 */
export function outputText(carry: string, piece: string, final: boolean) {
  const input = carry + piece;
  const tail = final ? undefined : incomplete.exec(input);
  const body = tail ? input.slice(0, tail.index) : input;

  return { text: body.replace(complete, ""), carry: tail ? tail[0] : "" };
}

export type StreamOutput = {
  chunks: { offset: number; text: string }[];
  nextOffset: number;
  carry: string;
};

export function emptyOutput(): StreamOutput {
  return { chunks: [], nextOffset: 0, carry: "" };
}

export interface OutputUpdate {
  output: StreamOutput;
  reset: boolean;
}

export function retainOutput(previous: StreamOutput, storedBytes: number): OutputUpdate {
  const reset: boolean = storedBytes < previous.nextOffset;

  return { output: reset ? emptyOutput() : previous, reset };
}

export function mergeOutput(
  previous: StreamOutput,
  piece: TaskOutput,
): OutputUpdate & { final: boolean; hasUnreadBytes: boolean } {
  // The agent restarts at offset 0 when the stored file shrank or is gone, so drop the old text.
  const reset = piece.offset !== previous.nextOffset;
  const final = piece.finished && piece.nextOffset >= piece.storedBytes;
  let output: StreamOutput = reset ? emptyOutput() : previous;

  if (piece.text || (final && output.carry)) {
    const clean: ReturnType<typeof outputText> = outputText(output.carry, piece.text, final);

    output = {
      chunks: [
        ...output.chunks,
        ...(clean.text ? [{ offset: piece.offset, text: clean.text }] : []),
      ],
      nextOffset: piece.nextOffset,
      carry: clean.carry,
    };
  }

  return {
    output,
    reset,
    final,
    hasUnreadBytes: piece.nextOffset < piece.storedBytes,
  };
}
