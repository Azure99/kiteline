import { responseNotice } from "../src/lib/read-failure";
import { expect, test, vi } from "vitest";
import { createApiClient, ApiError } from "@kiteline/shared/protocol/client";
import { serverUnreachable } from "../src/lib/api";

function client(response: () => Promise<Response>): ReturnType<typeof createApiClient> {
  return createApiClient({
    newId: () => "request",
    request: async (_path, _options, consume) => consume(await response()),
  });
}

test("a lost activation response remains unknown and can be recognized as unreachable", async () => {
  const api = client(async () => {
    throw new TypeError("Failed to fetch");
  });

  const error = await api.post("/activate").catch((failure: unknown) => failure);

  expect(error).toMatchObject({ outcome: "unknown", category: "connection" });
  expect(serverUnreachable(error)).toBe(true);
});

test.each([502, 503, 504])(
  "unstructured gateway %s is unreachable, a server error is not",
  async (status) => {
    const gateway = client(async () => new Response("Bad gateway", { status }));

    expect(serverUnreachable(await gateway.api("/devices").catch((error: unknown) => error))).toBe(
      true,
    );

    const server = client(
      async () =>
        new Response(JSON.stringify({ error: { code: "io_error", message: "server diagnosis" } }), {
          status,
        }),
    );

    expect(serverUnreachable(await server.api("/devices").catch((error: unknown) => error))).toBe(
      false,
    );
  },
);

test("426 is unreachable for automatic reads without changing explicit error reporting", async () => {
  const api = client(
    async () =>
      new Response(
        JSON.stringify({ error: { code: "version_mismatch", message: "different version" } }),
        { status: 426 },
      ),
  );

  const caught = vi.fn();

  await api.api("/devices").catch(caught);

  expect(caught).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ code: "version_mismatch" }),
  );

  expect(serverUnreachable(caught.mock.calls[0]![0])).toBe(true);
});

test("background offline and connectivity failures do not become notices while explicit errors retain their reason", () => {
  const offline = new ApiError("offline", "Device is offline");

  expect(responseNotice(offline)).toBeUndefined();
  expect(offline.code).toBe("offline");
  const unreachable = new ApiError("io_error", "Failed to fetch", "unknown");

  unreachable.category = "connection";
  expect(responseNotice(unreachable)).toBeUndefined();
  expect(responseNotice(new ApiError("version_mismatch", "Different version"))).toBeUndefined();
  const failure = new ApiError("forbidden", "Permission denied");

  expect(responseNotice(failure)).toBe(failure);
});
