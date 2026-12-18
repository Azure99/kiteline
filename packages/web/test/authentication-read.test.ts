import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, expect, test, vi } from "vitest";
import { limits } from "@kiteline/shared/protocol";
import { readAuthentication } from "../src/lib/auth-request";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test.each([
  { path: "/api/session", reply: { expiresAt: "2026-12-09T00:00:00Z" } },
  { path: "/api/bootstrap", reply: { initialized: false } },
] as const)(
  "$path can recover after a server accepts HTTP but never responds",
  async ({ path, reply }) => {
    let respond = false;
    let received!: () => void;

    const firstRequest = new Promise<void>((resolve) => {
      received = resolve;
    });

    const requests: string[] = [];

    const server = createServer((request, response) => {
      requests.push(new URL(request.url!, "http://local").pathname);
      if (respond) {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
      } else {
        received();
      }
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("The test HTTP server has no TCP address");
    }

    const origin = `http://127.0.0.1:${address.port}`;
    const nativeFetch = globalThis.fetch;

    vi.stubGlobal("window", new EventTarget());

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>((input, options) =>
        nativeFetch(new URL(String(input), origin), options),
      ),
    );

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const rejected = expect(readAuthentication(path)).rejects.toMatchObject({
        code: "timeout",
        category: "connection",
      });

      await firstRequest;
      await vi.advanceTimersByTimeAsync(limits.interactionTimeout);
      await rejected;
      respond = true;
      await expect(readAuthentication(path)).resolves.toEqual(reply);
      expect(requests).toEqual([path, path]);
    } finally {
      vi.useRealTimers();
      server.closeAllConnections();

      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
);
