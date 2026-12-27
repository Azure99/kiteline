import { attachmentDirectoryName, type ErrorCode } from "@kiteline/shared/protocol";
import type { TFunction } from "i18next";
import { gitBlockedLabel } from "../i18n/git";
import { errorReason } from "../lib/api";
import type { UploadRow, UploadSummary } from "./uploads";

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
    result = translate(($) => $.files.unconfirmedCount, { count: summary.unknown });
  } else {
    return undefined;
  }

  if (!summary.pending) {
    return result;
  }

  return translate(($) => $.files.attachResultsAdding, { result, count: summary.pending });
}

function attachmentReason(translate: TFunction, code: ErrorCode): string {
  if (code === "offline") {
    return translate(($) => $.files.attachmentConnectionUnavailable);
  }

  if (code === "permission_denied") {
    return translate(($) => $.files.attachmentPermission);
  }

  return translate(($) => $.errors[code]);
}

export function attachmentErrorMessage(
  translate: TFunction,
  { row, showRetry }: { row: UploadRow; showRetry: boolean },
): string | undefined {
  const { status, error }: UploadRow = row;

  const { code, waitingFor } = errorReason(error);

  if (status === "unknown") {
    let reason: string = "";

    if (waitingFor) {
      reason = gitBlockedLabel(translate, waitingFor, "check");
    } else if (code === "offline" || code === "timeout") {
      reason = attachmentReason(translate, code);
    }

    const retry: string = showRetry
      ? translate(($) => $.files.attachmentRetrySkips)
      : translate(($) => $.files.attachmentNoAutomaticRetry);

    return translate(($) => $.files.attachmentCheck, {
      reason,
      directory: attachmentDirectoryName,
      retry,
    }).trimStart();
  }

  if (status !== "failed") {
    return undefined;
  }

  if (code === "forbidden") {
    return translate(($) => $.files.attachmentRejected);
  }

  if (!code || code === "io_error") {
    return translate(($) => $.files.attachmentNotAdded);
  }

  return translate(($) => $.files.attachmentNotAddedWithReason, {
    reason: waitingFor ? gitBlockedLabel(translate, waitingFor) : attachmentReason(translate, code),
  });
}
