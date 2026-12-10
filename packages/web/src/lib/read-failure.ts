import { ApiError } from "@kiteline/shared/protocol/client";

interface ReadFailure {
  kind: "unavailable" | "connection" | "response";
  notice: "hidden" | "health-check" | "response";
  cursor: "retain" | "restart" | "release" | "discard";
  rejectedBeforeForwarding?: true;
}

export function classifyReadFailure(error: unknown): ReadFailure {
  if (!(error instanceof ApiError))
    return { kind: "response", notice: "response", cursor: "release" };
  if (error.code === "offline" || error.code === "version_mismatch")
    return { kind: "unavailable", notice: "hidden", cursor: "discard" };
  if (error.category === "connection")
    return { kind: "connection", notice: "health-check", cursor: "release" };
  if (error.outcome === "unknown")
    return { kind: "response", notice: "response", cursor: "release" };
  if (error.outcome === undefined)
    return {
      kind: "response",
      notice: "response",
      cursor: error.code === "conflict" ? "restart" : "retain",
      rejectedBeforeForwarding: true,
    };
  if (error.code === "conflict") return { kind: "response", notice: "response", cursor: "restart" };
  if (error.code === "busy") return { kind: "response", notice: "response", cursor: "release" };
  return { kind: "response", notice: "response", cursor: "discard" };
}

export function isConnectionFailure(error: unknown): boolean {
  return classifyReadFailure(error).kind !== "response";
}

export function responseNotice(error: unknown): unknown {
  return classifyReadFailure(error).notice === "response" ? error : undefined;
}
