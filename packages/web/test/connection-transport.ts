import { vi } from "vitest";
import type { ConnectionSocket } from "../src/lib/browser-connection";

const socketConnecting = 0;
const socketOpen = 1;
const socketClosed = 3;

export class FakeSocket {
  readyState = socketConnecting;
  onopen: ConnectionSocket["onopen"] = null;
  onmessage: ConnectionSocket["onmessage"] = null;
  onclose: ConnectionSocket["onclose"] = null;
  onerror: ConnectionSocket["onerror"] = null;
  send = vi.fn();
  close = vi.fn(() => {
    this.readyState = socketClosed;
  });

  open(): void {
    this.readyState = socketOpen;
    this.onopen?.(new Event("open"));
  }

  receive(data: ArrayBuffer | string): void {
    this.onmessage?.(new MessageEvent("message", { data }));
  }

  closed(): void {
    this.readyState = socketClosed;
    this.onclose?.(Object.assign(new Event("close"), { code: 1000, reason: "", wasClean: true }));
  }

  error(): void {
    this.onerror?.(new Event("error"));
  }

  get transport(): ConnectionSocket {
    return this;
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;

  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });

  return { promise, resolve, reject };
}
