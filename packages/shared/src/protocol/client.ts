import {
  appVersion,
  OperationError,
  rpcTraits,
  type KitelineError,
  type ChannelParams,
  type ChannelReady,
  type FileMeta,
  type FileReadPurpose,
  type FileTarget,
  type Outcome,
  type Reply,
  type RpcArguments,
  type RpcReply,
  type RpcMethod,
  type RpcResult,
  type SavedFile,
  type TerminalMeta,
  type UploadedFile,
} from "./index.js";

export type ApiErrorCategory = "response" | "gateway" | "connection";

export class ApiError extends Error {
  category: ApiErrorCategory = "response";
  constructor(
    public code: string,
    message: string,
    public outcome?: Outcome,
    public details?: unknown,
    public result?: unknown,
  ) {
    super(message);
  }
}
export function apiError(error: KitelineError, outcome?: Outcome, result?: unknown) {
  return new ApiError(error.code, error.message, outcome, error.details, result);
}

export interface UnconfirmedTerminalCreation {
  sessionId: string;
  startupRejected: boolean;
}

export function unconfirmedTerminalCreation(
  error: unknown,
): UnconfirmedTerminalCreation | undefined {
  if (!(error instanceof ApiError || error instanceof OperationError)) {
    return;
  }

  if (error.outcome !== "unknown") {
    return;
  }

  const result: unknown = error.result;

  if (!result || typeof result !== "object" || !("sessionId" in result)) {
    return;
  }

  const sessionId: unknown = result.sessionId;

  if (typeof sessionId !== "string" || !sessionId) {
    return;
  }

  return { sessionId, startupRejected: error.code === "unsupported" };
}

const gatewayStatuses = new Set([502, 503, 504]);

export const noOperationResult = "No operation result was received";

function isKitelineError(value: unknown): value is KitelineError {
  const error = value as KitelineError | null;

  return typeof error?.code === "string" && typeof error.message === "string";
}

export function isReply(value: unknown): value is Reply {
  const reply = value as Reply | null;

  return (
    !!reply &&
    typeof reply === "object" &&
    ((reply.outcome === "succeeded" && Object.hasOwn(reply, "result")) ||
      ((reply.outcome === "failed" || reply.outcome === "partial" || reply.outcome === "unknown") &&
        isKitelineError(reply.error)))
  );
}

function httpError(status: number, body: unknown): ApiError {
  const error = (body as { error?: unknown } | null)?.error;

  if (!isKitelineError(error)) {
    throw new Error(`Invalid HTTP ${status} error response`);
  }

  const failure = apiError(error);

  if (gatewayStatuses.has(status)) {
    failure.category = "gateway";
  }

  return failure;
}

export function fileWriteReply(body: unknown, purpose: "upload"): UploadedFile;
export function fileWriteReply(body: unknown, purpose: "save"): SavedFile;
export function fileWriteReply(body: unknown, purpose: "attachment"): UploadedFile;
export function fileWriteReply(
  body: unknown,
  purpose: "save" | "upload" | "attachment",
): UploadedFile | SavedFile {
  const reply = body as Reply<SavedFile> | null;

  if (isReply(reply)) {
    if (reply.outcome === "succeeded") {
      const result = reply.result;

      if (
        typeof result?.path === "string" &&
        typeof result.size === "number" &&
        (purpose !== "save" || typeof result.revision === "string")
      ) {
        return result;
      }
    } else {
      throw apiError(reply.error, reply.outcome, reply.result);
    }
  }

  throw new ApiError("io_error", "The file write result is incomplete", "unknown");
}

type ResponseLoss = (typeof rpcTraits)[keyof typeof rpcTraits]["responseLoss"];

type PublicChannelParams = Omit<ChannelParams, "http.proxy" | "file.read"> & {
  "file.read": ChannelParams["file.read"] & {
    purpose: Exclude<FileReadPurpose, "download">;
  };
};

type ContentParams<T> = T extends unknown ? Omit<T, "workspaceId" | "path"> : never;

export function fileDownloadPath(target: FileTarget) {
  return `/api/devices/${encodeURIComponent(target.deviceId)}/download?${new URLSearchParams({ workspaceId: target.workspaceId, path: target.path })}`;
}

export function versionedPath(path: string) {
  const url = new URL(path, "https://kiteline.invalid");

  url.searchParams.set("appVersion", appVersion);

  return url.pathname + url.search;
}

interface ServiceWrites {
  "devices.rename": Reply<Record<string, never>>;
  "file.write": Reply<SavedFile | UploadedFile>;
}

export type ReceiptMethod = RpcMethod | keyof ServiceWrites;
export type ReceiptReply<M extends ReceiptMethod> = M extends RpcMethod
  ? RpcReply<M>
  : ServiceWrites[M & keyof ServiceWrites];

export interface WriteRequest<M extends ReceiptMethod> {
  deviceId: string;
  id: string;
  method: M;
  signal?: AbortSignal;
}

interface ClientHost {
  recoverWrite?<M extends RpcMethod>(
    request: WriteRequest<M>,
    error: unknown,
  ): Promise<RpcReply<M>>;
  request<T>(
    path: string,
    options: RequestInit,
    consume: (response: Response) => Promise<T>,
  ): Promise<T>;
  newId(): string;
  observeServerVersion?(version: string | null): void;
  unauthenticated?(): void;
}

export function createApiClient(host: ClientHost): {
  responseError(status: number, body: unknown): ApiError;
  request<T>(
    path: string,
    options: RequestInit,
    consume: (response: Response) => Promise<T>,
    responseLoss?: ResponseLoss,
  ): Promise<T>;
  api<T>(path: string, options?: RequestInit, responseLoss?: ResponseLoss): Promise<T>;
  post<T>(
    path: string,
    value?: unknown,
    signal?: AbortSignal,
    responseLoss?: ResponseLoss,
  ): Promise<T>;
  openChannel<K extends keyof PublicChannelParams>(
    deviceId: string,
    kind: K,
    params: PublicChannelParams[K],
    signal?: AbortSignal,
  ): Promise<ChannelReady<K extends "terminal.attach" ? TerminalMeta : FileMeta>>;
  cancelChannel(channelId: string): Promise<{ found: boolean }>;
  fileChannel<K extends "file.read" | "file.write">(
    target: FileTarget,
    kind: K,
    params: ContentParams<Exclude<PublicChannelParams[K], { purpose: "attachment" }>>,
    signal?: AbortSignal,
  ): Promise<ChannelReady<FileMeta>>;
  cancelRequest(deviceId: string, requestId: string): Promise<unknown>;
  rpcReply<A extends RpcArguments>(deviceId: string, id: string, args: A): Promise<RpcReply<A[0]>>;
  rpc<A extends RpcArguments>(deviceId: string, ...args: A): Promise<RpcResult<A[0]>>;
} {
  function responseError(status: number, body: unknown): ApiError {
    const failure = httpError(status, body);

    if (status === 401) {
      host.unauthenticated?.();
    }

    return failure;
  }

  async function request<T>(
    path: string,
    options: RequestInit,
    consume: (response: Response) => Promise<T>,
    responseLoss: ResponseLoss = !!options.method && !["GET", "HEAD"].includes(options.method)
      ? "unknown"
      : "read-error",
  ): Promise<T> {
    let response: Response | undefined;

    try {
      return await host.request(versionedPath(path), options, async (received) => {
        response = received;
        host.observeServerVersion?.(response.headers.get("x-kiteline-version"));
        if (!response.ok) {
          throw responseError(response.status, await response.json());
        }

        return consume(response);
      });
    } catch (error) {
      if (error instanceof ApiError) {
        throw error;
      }

      const serverUnreachable =
        error instanceof TypeError || !!(response && gatewayStatuses.has(response.status));

      if (responseLoss === "unknown") {
        const failure = new ApiError("io_error", noOperationResult, "unknown");

        if (serverUnreachable) {
          failure.category = "connection";
        }

        throw failure;
      }

      if (options.signal?.aborted) {
        throw error;
      }

      if (serverUnreachable) {
        const failure = new ApiError(
          "io_error",
          response && gatewayStatuses.has(response.status)
            ? `HTTP ${response.status} ${response.statusText}`
            : (error as Error).message,
        );

        failure.category = "connection";
        throw failure;
      }

      throw error;
    }
  }

  function api<T>(
    path: string,
    options: RequestInit = {},
    responseLoss?: ResponseLoss,
  ): Promise<T> {
    return request(
      path,
      {
        ...options,
        headers: {
          ...(options.body ? { "content-type": "application/json" } : {}),
          ...options.headers,
        },
      },
      (response) => response.json() as Promise<T>,
      responseLoss,
    );
  }

  function post<T>(
    path: string,
    value: unknown = {},
    signal?: AbortSignal,
    responseLoss?: ResponseLoss,
  ): Promise<T> {
    return api<T>(path, { method: "POST", body: JSON.stringify(value), signal }, responseLoss);
  }

  function cancelRequest(deviceId: string, requestId: string) {
    return api(
      `/api/devices/${encodeURIComponent(deviceId)}/requests/${encodeURIComponent(requestId)}`,
      { method: "DELETE" },
    );
  }

  function openChannel<K extends keyof PublicChannelParams>(
    deviceId: string,
    kind: K,
    params: PublicChannelParams[K],
    signal?: AbortSignal,
  ): Promise<ChannelReady<K extends "terminal.attach" ? TerminalMeta : FileMeta>> {
    return post(
      `/api/devices/${encodeURIComponent(deviceId)}/channels`,
      { kind, params },
      signal,
      "read-error",
    );
  }

  function cancelChannel(channelId: string) {
    return api<{ found: boolean }>(`/api/channels/${encodeURIComponent(channelId)}`, {
      method: "DELETE",
    });
  }

  async function fileChannel<K extends "file.read" | "file.write">(
    target: FileTarget,
    kind: K,
    params: ContentParams<Exclude<PublicChannelParams[K], { purpose: "attachment" }>>,
    signal?: AbortSignal,
  ): Promise<ChannelReady<FileMeta>> {
    const channelParams: PublicChannelParams["file.read" | "file.write"] = {
      workspaceId: target.workspaceId,
      path: target.path,
      ...params,
    };

    const ready = await openChannel(
      target.deviceId,
      kind,
      channelParams as PublicChannelParams[K],
      signal,
    );

    if (signal?.aborted) {
      void cancelChannel(ready.channelId).catch(() => {});
      throw new DOMException("The operation was aborted", "AbortError");
    }

    return ready;
  }

  async function rpcReply<A extends RpcArguments>(
    deviceId: string,
    id: string,
    [method, params, signal]: A,
  ): Promise<RpcReply<A[0]>> {
    const responseLoss = rpcTraits[method].responseLoss;

    let reply: RpcReply<A[0]>;

    try {
      reply = await post<RpcReply<A[0]>>(
        `/api/devices/${encodeURIComponent(deviceId)}/rpc`,
        { id, method, params },
        signal,
        responseLoss,
      );
    } catch (error) {
      if (responseLoss !== "unknown" || !host.recoverWrite) {
        throw error;
      }

      reply = await host.recoverWrite<A[0]>({ deviceId, id, method, signal }, error);
    }

    if (!isReply(reply)) {
      throw new ApiError(
        "io_error",
        "The RPC reply is incomplete",
        responseLoss === "unknown" ? "unknown" : "failed",
      );
    }

    return reply;
  }

  async function rpc<A extends RpcArguments>(
    deviceId: string,
    ...args: A
  ): Promise<RpcResult<A[0]>> {
    const reply = await rpcReply(deviceId, host.newId(), args);

    if (reply.outcome !== "succeeded") {
      throw apiError(reply.error, reply.outcome, reply.result);
    }

    return reply.result;
  }

  return {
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
  };
}
