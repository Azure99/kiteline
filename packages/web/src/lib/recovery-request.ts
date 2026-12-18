import { ApiError } from "@kiteline/shared/protocol/client";

interface RecoveryRequest<T> {
  signal?: AbortSignal;
  request(signal: AbortSignal): Promise<T>;
  releaseLate?(value: T): void | Promise<void>;
}

export async function requestOnRecovery<T>({
  signal,
  request,
  releaseLate,
}: RecoveryRequest<T>): Promise<T> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const cancel = (): void => controller.abort(signal?.reason);

  const recover = (): void => {
    const failure = new ApiError("io_error", "The server connection changed");

    failure.category = "connection";
    controller.abort(failure);
  };

  signal?.addEventListener("abort", cancel, { once: true });
  window.addEventListener("kiteline:connected", recover);
  if (signal?.aborted) {
    cancel();
  }

  let abort!: () => void;

  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(controller.signal.reason);
    controller.signal.addEventListener("abort", abort, { once: true });
    if (controller.signal.aborted) {
      abort();
    }
  });

  try {
    const pending = request(controller.signal).then(async (value) => {
      if (!controller.signal.aborted) {
        return value;
      }

      await releaseLate?.(value);
      throw controller.signal.reason;
    });

    return await Promise.race([pending, cancelled]);
  } finally {
    signal?.removeEventListener("abort", cancel);
    window.removeEventListener("kiteline:connected", recover);
    controller.signal.removeEventListener("abort", abort);
  }
}
