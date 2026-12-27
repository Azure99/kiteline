import {
  attachmentDirectoryName,
  errorCodes,
  gitBlocker,
  type ErrorCode,
} from "@kiteline/shared/protocol";
import type { TFunction } from "i18next";
import { gitBlockedLabel } from "../i18n/git";
import { ApiError } from "../lib/api";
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
    result = translate(($) => $.files.attachUnconfirmed, { count: summary.unknown });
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

  const code: ErrorCode | undefined =
    error instanceof ApiError
      ? errorCodes.find((candidate: ErrorCode): boolean => candidate === error.code)
      : undefined;

  if (status === "unknown") {
    const reason: string =
      code === "offline" || code === "timeout" ? attachmentReason(translate, code) : "";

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

  const waitingFor = error instanceof ApiError ? gitBlocker(error) : undefined;

  return translate(($) => $.files.attachmentNotAddedWithReason, {
    reason: waitingFor ? gitBlockedLabel(translate, waitingFor) : attachmentReason(translate, code),
  });
}
