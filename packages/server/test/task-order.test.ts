import { once } from "node:events";
import { expect, test } from "vitest";
import { WebSocket } from "ws";
import { agentPath, hello, serverFixture } from "./fixture.js";

test("task summaries keep device registration order when agents connect in reverse order", async () => {
  const { app, store, origin, close } = await serverFixture();
  const first = store.bind(store.newBinding().code, "First registered");
  const second = store.bind(store.newBinding().code, "Second registered");
  const login = store.createLogin(60_000);
  const sockets: WebSocket[] = [];

  try {
    for (const identity of [second, first]) {
      const socket = new WebSocket(origin.replace("http:", "ws:") + agentPath, {
        headers: { authorization: `Bearer ${identity.deviceToken}` },
      });

      sockets.push(socket);
      await once(socket, "open");
      const welcome = once(socket, "message");

      socket.send(JSON.stringify(hello()));
      await welcome;
      socket.send(JSON.stringify({ type: "tasks.snapshot", revision: 0, items: [] }));

      await expect
        .poll(() => app.connections.taskSummaries(login, identity.deviceId).length)
        .toBe(1);
    }

    expect(app.connections.taskSummaries(login).map((summary) => summary.deviceId)).toEqual([
      first.deviceId,
      second.deviceId,
    ]);
  } finally {
    for (const socket of sockets) {
      socket.terminate();
    }

    await close();
  }
});
