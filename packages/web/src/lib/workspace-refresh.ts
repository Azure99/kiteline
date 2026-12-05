import { limits } from "@kiteline/shared/protocol";

export const defaultRefreshInterval = 15_000;

export function startWorkspaceRefresh({
  deviceId,
  workspaceId,
  run,
  debounce = limits.watchDebounce,
  interval = defaultRefreshInterval,
}: {
  deviceId: string;
  workspaceId: string;
  run(signal: AbortSignal): unknown;
  debounce?: number;
  interval?: number;
}) {
  const controller = new AbortController();
  let running = false,
    pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const perform = async () => {
    if (controller.signal.aborted || document.hidden) return;
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      await run(controller.signal);
    } catch (error) {
      console.error("Workspace refresh failed", error);
    } finally {
      running = false;
      if (pending && !controller.signal.aborted) {
        pending = false;
        schedule();
      }
    }
  };
  const schedule = () => {
    if (controller.signal.aborted || document.hidden) return;
    timer ??= setTimeout(() => {
      timer = undefined;
      void perform();
    }, debounce);
  };
  const event = (event: WindowEventMap["kiteline:event"]) => {
    const value = event.detail;
    if (
      value.type === "workspace.changed" &&
      value.deviceId === deviceId &&
      value.workspaceId === workspaceId
    )
      schedule();
  };
  const visible = () => {
    if (!document.hidden) schedule();
  };
  window.addEventListener("kiteline:event", event);
  window.addEventListener("kiteline:connected", schedule);
  document.addEventListener("visibilitychange", visible);
  const periodic = setInterval(schedule, interval);
  void perform();

  return {
    manual() {
      if (!running) void perform();
    },
    stop() {
      controller.abort();
      clearTimeout(timer);
      clearInterval(periodic);
      window.removeEventListener("kiteline:event", event);
      window.removeEventListener("kiteline:connected", schedule);
      document.removeEventListener("visibilitychange", visible);
    },
  };
}
