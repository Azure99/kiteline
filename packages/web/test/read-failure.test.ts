import { expect, test } from "vitest";
import { ApiError } from "@kiteline/shared/protocol/client";
import { classifyReadFailure } from "../src/lib/read-failure";

test.each([
  {
    description: "duplicate request ID before forwarding",
    error: new ApiError("conflict", "Duplicate request ID"),
    cursor: "request-id-conflict",
  },
  {
    description: "server busy",
    error: new ApiError("busy", "Not forwarded"),
    cursor: "not-forwarded",
  },
  {
    description: "expired cursor",
    error: new ApiError("conflict", "Expired", "failed"),
    cursor: "expired",
  },
  {
    description: "device limit",
    error: new ApiError("limit_exceeded", "Too large", "failed"),
    cursor: "closed",
  },
  {
    description: "device busy",
    error: new ApiError("busy", "Cursor is being read", "failed"),
    cursor: "busy",
  },
  {
    description: "unknown receipt",
    error: new ApiError("timeout", "No receipt", "unknown"),
    cursor: "uncertain",
  },
  { description: "offline device", error: new ApiError("offline", "No device"), cursor: "closed" },
  {
    description: "incompatible device",
    error: new ApiError("version_mismatch", "Different version"),
    cursor: "closed",
  },
  { description: "network error", error: new TypeError("Failed to fetch"), cursor: "uncertain" },
])("$description has one cursor policy", ({ error, cursor }) => {
  expect(classifyReadFailure(error).cursor).toBe(cursor);
});
