import { serverUnreachable } from "../lib/api";
import { useEffect, useEffectEvent, useRef } from "react";
import {
  reportKey,
  retainsNotice,
  type BrowserEvent,
  type Device,
} from "@kiteline/shared/protocol";
import { i18n } from "../i18n";
import { emit } from "../lib/events";
import { navigate, workspaceDestination } from "../lib/navigation";
import { noticeTime, type ReceivedReport } from "./reports";
import type { useTerminalView } from "./use-terminal-view";

type TerminalTarget = WindowEventMap["kiteline:notification-target"]["detail"];

// Preserve server show/clear order across preference changes and authentication remounts.
let serverEventDelivery = Promise.resolve();

export function useNotificationClick(
  requestView: ReturnType<typeof useTerminalView>["requestView"],
): void {
  useEffect(() => {
    const receive = ({ data }: MessageEvent) => {
      if (data?.type !== "open-terminal") {
        return;
      }

      const target: TerminalTarget = data.report;

      navigate(workspaceDestination(target, "terminal", { session: target.sessionId }));
      // App receives clicks even before login or the lazy Workbench has finished loading.
      requestView({ ...target, focusInput: true });
      emit("kiteline:notification-target", target);
    };

    navigator.serviceWorker?.addEventListener("message", receive);

    return () => navigator.serviceWorker?.removeEventListener("message", receive);
  }, [requestView]);
}

export function useNotificationTarget(opened: () => void) {
  const openTarget = useEffectEvent(opened);

  useEffect(() => {
    const receive = () => openTarget();

    window.addEventListener("kiteline:notification-target", receive);

    return () => window.removeEventListener("kiteline:notification-target", receive);
  }, []);
}

async function registration() {
  const current = await navigator.serviceWorker.register("/notification-worker/sw.js");

  if (!current.active) {
    const worker = current.installing || current.waiting!;

    await new Promise<void>((resolve, reject) => {
      worker.addEventListener("statechange", () => {
        if (worker.state === "activated") {
          resolve();
        }

        if (worker.state === "redundant") {
          reject(new Error("Notification worker failed to install"));
        }
      });
    });
  }

  return current;
}

export async function enableSystemNotifications() {
  if (!navigator.serviceWorker || !window.Notification) {
    throw new Error(i18n.t(($) => $.shell.notificationsUnavailable));
  }

  const permission = await Notification.requestPermission();

  if (permission !== "granted") {
    throw new Error(i18n.t(($) => $.shell.notificationsPermissionRequired));
  }

  await registration();
}

async function clearNotifications(
  message:
    | { type: "clear-all" }
    | { type: "clear"; report: Extract<BrowserEvent, { type: "notice.cleared" }> },
): Promise<void> {
  const current = await navigator.serviceWorker?.getRegistration("/notification-worker/");

  current?.active?.postMessage(message);
}

export async function closeSystemNotifications() {
  await clearNotifications({ type: "clear-all" });
}

export function useSystemNotifications(
  enabled: boolean,
  devices: readonly Device[],
  onError: (cause: unknown) => void,
): void {
  const reportError = useEffectEvent(onError);
  const seen = useRef(new Map<string, string>());

  const content = useEffectEvent((report: ReceivedReport) => {
    const workspace = devices
      .find((device) => device.id === report.deviceId)
      ?.snapshot?.workspaces.find((workspace) => workspace.id === report.workspaceId);

    const title =
      report.notice.body ||
      report.notice.title ||
      i18n.t(($) => {
        if (report.notice.state === "blocked") {
          return $.reports.blocked;
        }

        if (report.notice.state === "done") {
          return $.reports.done;
        }

        return report.notice.state === "error" ? $.reports.error : $.reports.notification;
      });

    const source = workspace ? `${workspace.name} · ${report.name}` : report.name;

    return {
      title,
      body: [report.notice.body && report.notice.title, source, noticeTime(report.receivedAt)]
        .filter(Boolean)
        .join("\n"),
    };
  });

  useEffect(() => {
    let subscribed = true;
    let retryUpdate = false;

    const failed = (error: unknown): void => {
      if (error instanceof TypeError || serverUnreachable(error)) {
        retryUpdate = true;

        return;
      }

      if (subscribed) {
        reportError(error);
      }
    };

    const updateWorker = (): void => {
      if (!enabled) {
        return;
      }

      retryUpdate = false;

      void navigator.serviceWorker
        ?.getRegistration("/notification-worker/")
        .then((current) => current?.update())
        .catch(failed);
    };

    const recovered = (): void => {
      if (retryUpdate) {
        updateWorker();
      }
    };

    if (!enabled) {
      void closeSystemNotifications().catch(failed);
    }
    // Workbench pages are outside the worker scope, so check for updates when they load.
    else {
      updateWorker();
    }

    const receive = async ({ detail: message }: WindowEventMap["kiteline:event"]) => {
      if (message.type === "notice.cleared") {
        await clearNotifications({ type: "clear", report: message });
      } else if (message.type === "terminal.notice") {
        // Only retained reports replay; live done/error must not replace their seen identity.
        if (retainsNotice(message.notice)) {
          const key = reportKey(message);

          if (seen.current.get(key) === message.noticeId) {
            return;
          }
        }

        if (enabled) {
          const current = await registration();

          if (subscribed) {
            current.active!.postMessage({ type: "notice", report: message, ...content(message) });
          }

          if (retainsNotice(message.notice)) {
            seen.current.set(reportKey(message), message.noticeId);
          }
        } else if (retainsNotice(message.notice)) {
          seen.current.set(reportKey(message), message.noticeId);
        }
      }
    };

    const receiveEvent = (event: WindowEventMap["kiteline:event"]) => {
      serverEventDelivery = serverEventDelivery.then(() => receive(event)).catch(failed);
    };

    const workerError = ({ data }: MessageEvent) => {
      if (data?.type === "notification-error") {
        failed(new Error(data.error));
      }
    };

    window.addEventListener("kiteline:connected", recovered);
    window.addEventListener("kiteline:event", receiveEvent);
    navigator.serviceWorker?.addEventListener("message", workerError);

    return () => {
      subscribed = false;
      window.removeEventListener("kiteline:connected", recovered);
      window.removeEventListener("kiteline:event", receiveEvent);
      navigator.serviceWorker?.removeEventListener("message", workerError);
    };
  }, [enabled]);
}
