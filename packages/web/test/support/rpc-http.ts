import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { vi } from "vitest";
import { record, string } from "@kiteline/shared/protocol";

export interface RpcRequest {
  id: string;
  method: string;
  params: Record<string, unknown>;
}

export function createRpcServer(
  handle: (request: RpcRequest, response: ServerResponse) => void,
  route?: (request: IncomingMessage, response: ServerResponse) => boolean,
): Server {
  return createServer((request, response) => {
    if (route?.(request, response)) {
      return;
    }

    if (request.method === "DELETE") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({}));

      return;
    }

    void (async () => {
      let body = "";

      for await (const chunk of request) {
        body += String(chunk);
      }

      const input = record(JSON.parse(body));

      handle(
        { id: string(input.id), method: string(input.method), params: record(input.params) },
        response,
      );
    })().catch((error: Error) => response.destroy(error));
  });
}

export async function serveRpc(
  handle: (request: RpcRequest, response: ServerResponse) => void,
  run: () => Promise<void>,
): Promise<void> {
  await serveHttp(createRpcServer(handle), run);
}

export async function serveHttp(
  server: Server,
  run: () => Promise<void>,
  onResponse?: () => void,
): Promise<void> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  routeFetchToServer(server, onResponse);
  try {
    await run();
  } finally {
    server.closeAllConnections();

    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

export function routeFetchToServer(server: Server, onResponse?: () => void): string {
  const address = server.address();

  if (!address || typeof address === "string") {
    throw new Error("No HTTP test address");
  }

  const origin = `http://127.0.0.1:${address.port}`;
  const nativeFetch = globalThis.fetch;

  vi.stubGlobal("fetch", async (path: RequestInfo | URL, options?: RequestInit) => {
    const response = await nativeFetch(new URL(String(path), origin), options);

    onResponse?.();

    return response;
  });

  return origin;
}

export function succeed(response: ServerResponse, request: RpcRequest, result: unknown): void {
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ id: request.id, outcome: "succeeded", result }));
}
