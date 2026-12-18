import { rpc } from "../lib/api";
import { classifyReadFailure } from "../lib/read-failure";
import type { ReadOptions } from "../lib/read-controller";
import { recoverFileSearch, type FileSearchState } from "./file-search-state";

interface ManualSearchOptions {
  deviceId: string;
  workspaceId: string;
  state: FileSearchState;
  enabled: boolean;
  current(): FileSearchState;
  connectionGeneration(): number | undefined;
  unavailable(): boolean;
  reading(): boolean;
  receive(next: FileSearchState): void;
}

export function manualSearchOptions(context: ManualSearchOptions): ReadOptions<void> {
  const { deviceId, workspaceId } = context;
  const submission = context.state.submission;

  return {
    enabled: context.enabled && submission?.status === "pending",
    dependencies: [deviceId, workspaceId, submission],
    recovered() {
      context.receive(recoverFileSearch(context.current()));
    },
    foreground: "keep",
    cancelled() {
      if (submission?.status !== "pending" || !context.reading()) {
        return;
      }

      submission.status = context.unavailable() ? "unavailable" : "interrupted";
    },
    read: async (io) => {
      if (!submission) {
        throw new Error("A search submission is required");
      }

      const input = submission.input;
      const wholeWord = input.mode === "content" && input.wholeWord;

      submission.connectionGeneration = context.connectionGeneration();
      try {
        const result = await rpc(
          deviceId,
          "files.search",
          {
            workspaceId,
            mode: input.mode,
            query: input.query,
            wholeWord,
            includeIgnored: input.includeIgnored,
          },
          io.signal,
        );

        io.commit(() => {
          const current = context.current();

          if (current.submission !== submission) {
            return;
          }

          submission.status = "succeeded";
          context.receive({ ...current, result: { ...result, query: input.query, wholeWord } });
        });
      } catch (error) {
        if (io.signal.aborted) {
          throw error;
        }

        await io.report(error);
        if (io.signal.aborted) {
          return;
        }

        const current = context.current();

        if (current.submission !== submission) {
          return;
        }

        const failure = classifyReadFailure(error);

        if (failure.kind === "unavailable") {
          submission.status = "unavailable";
        } else if (failure.kind === "connection") {
          submission.status = "connection-error";
        } else {
          submission.status = "response-error";
        }

        context.receive({ ...current });
      }
    },
  };
}
