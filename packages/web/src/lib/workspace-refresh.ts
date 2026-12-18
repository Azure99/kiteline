import { limits } from "@kiteline/shared/protocol";

export const defaultRefreshInterval = 15_000;

export function watchWorkspaceChanges({
  deviceId,
  workspaceId,
  invalidate,
  debounce = limits.watchDebounce,
  interval = defaultRefreshInterval,
}: {
  deviceId: string;
  workspaceId: string;
  invalidate(): void;
  debounce?: number;
  interval?: number;
}): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const schedule = (): void => {
    timer ??= setTimeout(() => {
      timer = undefined;
      invalidate();
    }, debounce);
  };

  const event = (event: WindowEventMap["kiteline:event"]): void => {
    const value = event.detail;

    if (
      value.type === "workspace.changed" &&
      value.deviceId === deviceId &&
      value.workspaceId === workspaceId
    ) {
      schedule();
    }
  };

  window.addEventListener("kiteline:event", event);
  const periodic = setInterval(schedule, interval);

  return () => {
    clearTimeout(timer);
    clearInterval(periodic);
    window.removeEventListener("kiteline:event", event);
  };
}
