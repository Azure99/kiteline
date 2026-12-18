import { expect, test, vi } from "vitest";
import { optionalString, string } from "@kiteline/shared/protocol";
import { createDirectoryPages } from "../src/files/directory-pages";
import { createDirectoryAgent } from "./directory-agent";
import { serveRpc, succeed } from "./support/rpc-http";

test("More rebuilds its target after a successful cursor page loses its HTTP receipt", async () => {
  const agent = createDirectoryAgent();
  const entries = ["a", "b", "c", "d", "e", "f"];

  agent.set(".", entries);
  let loseNextPage = false;
  let listRequests = 0;
  const released: string[] = [];
  let consumed: { cursor?: string; items: string[]; nextCursor?: string } | undefined;

  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));

  const store = createDirectoryPages({
    deviceId: "device",
    workspaceId: "workspace",
    onListed: () => {},
  });

  const shown = () => store.snapshot()["."]?.listing?.entries.items.map(({ name }) => name);

  try {
    await serveRpc(
      (request, response) => {
        void (async () => {
          if (request.method === "cursors.release") {
            const cursor = string(request.params.id);

            released.push(cursor);
            await agent.release(cursor);
            succeed(response, request, {});

            return;
          }

          expect(request.method).toBe("files.list");
          listRequests++;
          const cursor = optionalString(request.params.cursor);

          const result = await agent.list(
            { path: string(request.params.path), cursor },
            new AbortController().signal,
          );

          if (loseNextPage && cursor) {
            loseNextPage = false;

            consumed = {
              cursor,
              items: result.entries.items.map(({ name }) => name),
              nextCursor: result.entries.nextCursor,
            };

            response.destroy();

            return;
          }

          succeed(response, request, result);
        })().catch((error: Error) => response.destroy(error));
      },
      async () => {
        store.setActive(true);
        await store.load(".", "refresh");
        expect(shown()).toEqual(entries.slice(0, 2));
        const cursor = store.snapshot()["."]?.cursor;

        expect(cursor).toBeDefined();
        loseNextPage = true;
        await store.load(".", "append");
        expect(consumed).toEqual({ cursor, items: ["c", "d"], nextCursor: cursor });
        expect(shown()).toEqual(["a", "b"]);
        expect(store.snapshot()["."]?.error).toBeUndefined();
        expect(store.snapshot()["."]?.busy).toBe(false);
        expect(listRequests).toBe(2);
        await store.load(".", "append");
        expect(shown()).toEqual(entries.slice(0, 4));
        expect(agent.live()).toEqual([store.snapshot()["."]?.cursor]);
        expect(released).toContain(cursor);
        await store.load(".", "append");
        expect(shown()).toEqual(entries);
        expect(agent.live()).toEqual([]);
      },
    );
  } finally {
    store.dispose();
    await agent.expire();
    vi.unstubAllGlobals();
  }
});
