import { newId } from "./id";
import {
  errorCodes,
  gitBlocker,
  isGitWriteMethod,
  limits,
  type ErrorCode,
  type GitWriteMethod,
  type Outcome,
  type Reply,
} from "@kiteline/shared/protocol";
import { emit } from "./events";
import { requestOnRecovery } from "./recovery-request";
import {
  ApiError,
  apiError,
  createApiClient,
  isReply,
  noOperationResult,
  type WriteRequest,
  type ReceiptReply,
  type ReceiptMethod,
} from "@kiteline/shared/protocol/client";
import { i18n } from "../i18n";
import { gitBlockedLabel } from "../i18n/git";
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

function announceWriteResult(id: string, method: ReceiptMethod, reply?: Reply): void {
  const outcome: Outcome = reply?.outcome ?? "unknown";

  if (isGitWriteMethod(method)) {
    const error: ApiError | undefined =
      reply && reply.outcome !== "succeeded"
        ? apiError(reply.error, reply.outcome, reply.result)
        : undefined;

    const result = reply?.outcome === "succeeded" ? reply.result : undefined;

    emit("kiteline:write-result", { id, status: "git", method, outcome, error, result });

    return;
  }

  // Most failed writes may have started. Only a rejected launch or input proves otherwise.
  let status: Outcome | "notExecuted" = outcome;

  if (reply?.outcome === "failed") {
    const refusedInput: boolean =
      method === "sessions.send" &&
      (reply.error.code === "conflict" || reply.error.code === "unsupported");

    if (method === "sessions.create" || refusedInput) {
      status = "notExecuted";
    }
  }

  emit("kiteline:write-result", { id, status });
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

  // A PUT checks receipts before joining its prepared channel. A missing channel can
  // mean a reconnect. A missing path at preparation or in a file reply is unrelated.
  if (method === "file.write" && error.code === "not_found") {
    error.category = "connection";
    error.outcome = "unknown";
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

      announceWriteResult(id, method, reply);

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

  announceWriteResult(id, method);
  if (error.outcome === "unknown") {
    throw error;
  }

  throw new ApiError("io_error", noOperationResult, "unknown");
}

export async function renameDevice(deviceId: string, name: string): Promise<void> {
  const id = newId();
  let reply: Reply;

  try {
    reply = await api<Reply>(`/api/devices/${encodeURIComponent(deviceId)}`, {
      method: "PATCH",
      body: JSON.stringify({ id, name }),
    });

    if (!isReply(reply) || reply.id !== id) {
      throw new ApiError("io_error", noOperationResult, "unknown");
    }
  } catch (error) {
    reply = await recoverWrite({ id, deviceId, method: "devices.rename" }, error);
  }

  if (reply.outcome !== "succeeded") {
    throw apiError(reply.error, reply.outcome, reply.result);
  }
}

export function errorReason(error: unknown): { code?: ErrorCode; waitingFor?: GitWriteMethod } {
  if (!(error instanceof ApiError)) {
    return {};
  }

  const code: ErrorCode | undefined = errorCodes.find(
    (candidate: ErrorCode): boolean => candidate === error.code,
  );

  return { code, waitingFor: gitBlocker(error) };
}

export function errorMessage(
  error: unknown,
  { context, diagnostic = true }: { context?: "login" | "save"; diagnostic?: boolean } = {},
): string {
  const message = error instanceof Error ? error.message : String(error);
  const requestError: ApiError | undefined = error instanceof ApiError ? error : undefined;
  const outcome: ApiError["outcome"] = requestError?.outcome;
  const { code, waitingFor } = errorReason(requestError);

  const unresolved: "unknown" | "partial" | undefined =
    outcome === "unknown" || outcome === "partial" ? outcome : undefined;

  let summary: string = "";

  if (waitingFor) {
    if (unresolved) {
      summary = gitBlockedLabel(i18n.t, waitingFor, "check");
    } else {
      summary = gitBlockedLabel(i18n.t, waitingFor, context === "save" ? "save" : undefined);
    }
  } else if (outcome !== "unknown") {
    if (context === "login" && code === "unauthenticated") {
      summary = i18n.t(($) => $.auth.invalidCredentials);
    } else if (code) {
      summary = i18n.t(($) => $.errors[code]);
    } else {
      summary = i18n.t(($) => $.errors.requestFailed);
    }
  }

  const outcomeMessage: string = unresolved ? i18n.t(($) => $.errors[unresolved]) : "";

  let diagnosticMessage: string = message;

  if (requestError) {
    diagnosticMessage = diagnostic ? `[${requestError.code}] ${message}` : "";
  }

  return [outcomeMessage, summary, diagnosticMessage].filter(Boolean).join(" ");
}

export function serverUnreachable(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.category === "connection" || error.code === "version_mismatch")
  );
}
