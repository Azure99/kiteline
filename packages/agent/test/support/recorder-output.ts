import { PassThrough, type Readable } from "node:stream";
import type { RecorderMessage } from "@kiteline/shared/protocol/ipc";
import { readLines } from "@kiteline/shared/protocol/stdio";

export interface DelayedRecorderEnd {
  sessionId: string;
  message?: Extract<RecorderMessage, { type: "ended" }>;
  queued?: Buffer[];
  deliverEnd?: () => void;
  release?: () => void;
}

export function delayRecorderOutput(
  source: Readable,
  getDelayedEnd: () => DelayedRecorderEnd | undefined,
): PassThrough {
  const output = new PassThrough();
  let held: DelayedRecorderEnd | undefined;

  readLines(
    source,
    (line) => {
      if (held) {
        held.queued?.push(line);

        return;
      }

      const delayed = getDelayedEnd();

      if (delayed && !delayed.message) {
        const message: RecorderMessage = JSON.parse(line.toString());

        if (message.type === "ended" && message.sessionId === delayed.sessionId) {
          held = delayed;
          delayed.message = message;
          delayed.queued = [line];

          delayed.deliverEnd = () => {
            if (delayed.queued?.[0] !== line) {
              return;
            }

            delayed.queued.shift();
            output.write(Buffer.concat([line, Buffer.from("\n")]));
          };

          delayed.release = () => {
            if (held !== delayed) {
              return;
            }

            held = undefined;
            for (const pendingLine of delayed.queued ?? []) {
              output.write(Buffer.concat([pendingLine, Buffer.from("\n")]));
            }

            delayed.queued = [];
            if (source.readableEnded) {
              output.end();
            }
          };

          return;
        }
      }

      output.write(Buffer.concat([line, Buffer.from("\n")]));
    },
    (error) => output.destroy(error),
  );

  source.on("end", () => {
    if (!held) {
      output.end();
    }
  });

  return output;
}
