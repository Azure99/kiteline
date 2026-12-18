import { browserConnection } from "./browser-connection";

export function confirmConnectionHealth(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || browserConnection.snapshot().status !== "connected") {
    return Promise.resolve(false);
  }

  return new Promise<boolean>((resolve) => {
    const settle = (healthy: boolean): void => {
      unobserve();
      signal.removeEventListener("abort", cancel);
      resolve(healthy);
    };

    const cancel = (): void => settle(false);

    const unobserve = browserConnection.observeTerminal({
      inbound: () => settle(true),
      disconnected: () => settle(false),
      disconnect: () => settle(false),
    });

    signal.addEventListener("abort", cancel, { once: true });
    browserConnection.probe();
  });
}
