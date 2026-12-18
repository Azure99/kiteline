import type { TFunction } from "i18next";
import type { UploadSummary } from "./uploads";

export function attachmentResultLabel(
  translate: TFunction,
  summary: UploadSummary,
): string | undefined {
  let result: string;

  if (summary.failed && summary.unknown) {
    result = translate(($) => $.files.batchMixedResults, {
      failed: summary.failed,
      unknown: summary.unknown,
    });
  } else if (summary.failed) {
    result = translate(($) => $.files.attachFailed, { count: summary.failed });
  } else if (summary.unknown) {
    result = translate(($) => $.files.attachUnconfirmed, { count: summary.unknown });
  } else {
    return undefined;
  }

  if (!summary.pending) {
    return result;
  }

  return translate(($) => $.files.attachResultsAdding, { result, count: summary.pending });
}
