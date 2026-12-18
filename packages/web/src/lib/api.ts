import { newId } from "./id";
import { ApiError, createApiClient } from "@kiteline/shared/protocol/client";
import { i18n } from "../i18n";
import { en } from "../i18n/en";
import { observeServerVersion } from "./release";

export { ApiError, apiError } from "@kiteline/shared/protocol/client";
export const {
  responseError,
  request,
  api,
  post,
  openChannel,
  cancelChannel,
  fileChannel,
  cancelRequest,
  rpcReply,
  rpc,
} = createApiClient({
  request: async (path, options, consume) => consume(await fetch(path, options)),
  newId,
  observeServerVersion,
  unauthenticated: () => window.dispatchEvent(new Event("kiteline:unauthenticated")),
});

export function errorMessage(
  error: unknown,
  { context, diagnostic = true }: { context?: "login"; diagnostic?: boolean } = {},
): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof ApiError ? error.code : undefined;
  const outcome = error instanceof ApiError ? error.outcome : undefined;
  let summary = "";

  if (outcome !== "unknown") {
    if (context === "login" && code === "unauthenticated") {
      summary = i18n.t(($) => $.auth.invalidCredentials);
    } else if (code && Object.hasOwn(en.errors, code)) {
      summary = i18n.t(($) => $.errors[code as keyof typeof en.errors]);
    } else {
      summary = i18n.t(($) => $.errors.requestFailed);
    }
  }

  const outcomeMessage =
    outcome === "unknown" || outcome === "partial" ? i18n.t(($) => $.errors[outcome]) : "";

  let diagnosticMessage = "";

  if (diagnostic || !(error instanceof ApiError)) {
    diagnosticMessage = message;
    if (code) {
      diagnosticMessage = `[${code}] ${message}`;
    }
  }

  return [outcomeMessage, summary, diagnosticMessage].filter(Boolean).join(" ");
}

export function serverUnreachable(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.category === "connection" || error.code === "version_mismatch")
  );
}
