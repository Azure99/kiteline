import { WebSocket } from "ws";
import { AppError, limits } from "./index.js";

type DisconnectHandler = (socket: WebSocket) => void;

export function heartbeat(socket: WebSocket, onDisconnect?: DisconnectHandler): void {
  let lastPong = Date.now();

  socket.on("pong", () => {
    lastPong = Date.now();
  });

  const timer = setInterval(() => {
    if (Date.now() - lastPong >= limits.heartbeatTimeout) {
      onDisconnect?.(socket);
      socket.terminate();
    } else if (socket.readyState === WebSocket.OPEN) {
      socket.ping();
    }
  }, limits.heartbeatInterval);

  socket.on("close", () => clearInterval(timer));
  socket.on("error", () => {});
}

export function controlWritable(socket: WebSocket, onDisconnect?: DisconnectHandler): boolean {
  if (socket.readyState !== WebSocket.OPEN) {
    return false;
  }

  if (socket.bufferedAmount > limits.controlMessageBytes * 2) {
    onDisconnect?.(socket);
    socket.close(1013, "control_backpressure");

    return false;
  }

  return true;
}

export function sendFrame(
  socket: WebSocket,
  data: string | Buffer,
  binary = Buffer.isBuffer(data),
) {
  if (socket.readyState !== WebSocket.OPEN) {
    throw new AppError("cancelled", "Data connection closed");
  }

  const bytes = Buffer.byteLength(data);

  if (bytes > (binary ? limits.dataChunkBytes : limits.controlMessageBytes)) {
    throw new AppError("limit_exceeded", "Data frame exceeds the size limit");
  }

  if (socket.bufferedAmount + bytes > limits.terminalPendingBytes) {
    throw new AppError(
      "limit_exceeded",
      "Display transmission backlog exceeds the limit; reconnect",
    );
  }

  socket.send(data, { binary });
}
