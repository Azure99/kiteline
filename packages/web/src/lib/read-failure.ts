import { ApiError } from "@kiteline/shared/protocol/client";

interface ReadFailure {
  kind: "unavailable" | "connection" | "response";
  cursor: "not-forwarded" | "request-id-conflict" | "expired" | "uncertain" | "busy" | "closed";
}

export function classifyReadFailure(error: unknown): ReadFailure {
  if (!(error instanceof ApiError)) {
    return { kind: "response", cursor: "uncertain" };
  }

  if (error.code === "offline" || error.code === "version_mismatch") {
    return { kind: "unavailable", cursor: "closed" };
  }

  if (error.category === "connection") {
    return { kind: "connection", cursor: "uncertain" };
  }

  if (error.outcome === "unknown") {
    return { kind: "response", cursor: "uncertain" };
  }

  if (error.outcome === undefined) {
    const cursor = error.code === "conflict" ? "request-id-conflict" : "not-forwarded";

    return { kind: "response", cursor };
  }

  if (error.code === "conflict") {
    return { kind: "response", cursor: "expired" };
  }

  if (error.code === "busy") {
    return { kind: "response", cursor: "busy" };
  }

  return { kind: "response", cursor: "closed" };
}

export function isConnectionFailure(error: unknown): boolean {
  return classifyReadFailure(error).kind !== "response";
}

export function responseNotice(error: unknown): unknown {
  return classifyReadFailure(error).kind === "response" ? error : undefined;
}
