import { newId } from "./id";
import { limits, type Reply } from "@kiteline/shared/protocol";
import { emit } from "./events";
import { requestOnRecovery } from "./recovery-request";
import {
  ApiError,
  createApiClient,
  isReply,
  noOperationResult,
  type WriteRequest,
  type ReceiptReply,
  type ReceiptMethod,
} from "@kiteline/shared/protocol/client";
import { i18n } from "../i18n";
import { en } from "../i18n/en";
import { observeServerVersion, webCompatible } from "./release";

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
  recoverWrite,
  observeServerVersion,
  unauthenticated: () => window.dispatchEvent(new Event("kiteline:unauthenticated")),
});

const receiptRetryMs = 3000;

function waitForConnection(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      window.removeEventListener("online", done);
      window.removeEventListener("kiteline:connected", done);
      resolve();
    };

    const timer = setTimeout(done, receiptRetryMs);

    window.addEventListener("online", done);
    window.addEventListener("kiteline:connected", done);
    signal?.addEventListener("abort", done);
  });
}

export async function recoverWrite<M extends ReceiptMethod>(
  {
    deviceId,
    id,
    method,
    signal,
    checkSuccess,
  }: WriteRequest<M> & {
    checkSuccess?(reply: ReceiptReply<M>): void;
  },
  error: unknown,
): Promise<ReceiptReply<M>> {
  if (!(error instanceof ApiError) || signal?.aborted) {
    throw error;
  }

  if (!webCompatible() || error.code === "offline") {
    throw error;
  }

  if (error.outcome !== "unknown" && error.category !== "gateway") {
    throw error;
  }

  const query = new URLSearchParams({ method });
  const path = `/api/devices/${encodeURIComponent(deviceId)}/requests/${encodeURIComponent(id)}?${query}`;
  const deadline = performance.now() + limits.writeRetentionMs;

  emit("kiteline:write-result", { id, status: "checking" });

  while (!signal?.aborted) {
    try {
      const reply = await requestOnRecovery({
        signal,
        request: (readSignal) => api<ReceiptReply<M>>(path, { signal: readSignal }),
      });

      if (!isReply(reply) || reply.id !== id) {
        break;
      }

      if (reply.outcome === "succeeded") {
        checkSuccess?.(reply);
      }

      emit("kiteline:write-result", { id, status: reply.outcome });

      return reply;
    } catch (lookupError) {
      if (signal?.aborted || !webCompatible() || performance.now() >= deadline) {
        break;
      }

      if (!(lookupError instanceof ApiError) || lookupError.category === "response") {
        break;
      }

      await waitForConnection(signal);
    }
  }

  emit("kiteline:write-result", { id, status: "unknown" });
  if (error.outcome === "unknown") {
    throw error;
  }

  throw new ApiError("io_error", noOperationResult, "unknown");
}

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
