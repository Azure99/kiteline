import type { WebSocket } from "ws";
import type { Connections } from "../src/connections.js";
import { encodeControl } from "../src/control-message.js";

export function checkControlSends(connections: Connections, socket: WebSocket) {
  connections.send(socket, { type: "rpc.cancel", id: "request" });
  connections.send(socket, { type: "notices.reset" });
  // @ts-expect-error raw strings have not passed control-envelope encoding and budgeting
  connections.sendEncoded(socket, "raw text");
  // @ts-expect-error JSON serialization alone does not enforce the control-envelope budget
  connections.sendEncoded(socket, JSON.stringify({ type: "rpc.cancel", id: "request" }));
  const text = encodeControl({ type: "rpc.cancel", id: "request" });

  // @ts-expect-error callers must handle a control envelope that exceeds the size limit
  connections.sendEncoded(socket, text);
  if (text !== undefined) {
    connections.sendEncoded(socket, text);
  }
}
