import type { WebSocket } from "ws";
import type { Connections } from "../src/connections.js";

export function checkControlSends(connections: Connections, socket: WebSocket) {
  connections.send(socket, { type: "rpc.cancel", id: "request" });
  connections.send(socket, { type: "notices.reset" });
  const text = JSON.stringify({ type: "rpc.cancel", id: "request" });
  // @ts-expect-error serialized messages require the explicit sending entry point
  connections.send(socket, text);
  connections.sendSerialized(socket, text);
  // @ts-expect-error the serialized entry point accepts text, not message objects
  connections.sendSerialized(socket, { type: "rpc.cancel", id: "request" });
}
