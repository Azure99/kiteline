import { serverUnreachable } from "../lib/api";
import { useEffect, useEffectEvent, useRef } from "react";
import {
  noticeReport,
  reportKey,
  type Device,
  type SessionRoster,
  type TerminalReport,
} from "@kiteline/shared/protocol";
import { browserConnection, type BrowserConnectionSnapshot } from "../lib/browser-connection";
import { i18n } from "../i18n";
import { emit } from "../lib/events";
import { currentRoute, isWorkspaceRoute, navigate, workspaceDestination } from "../lib/navigation";
import { noticeTime, type ReceivedReport } from "./reports";
import type { useTerminalView } from "./use-terminal-view";

type TerminalTarget = WindowEventMap["kiteline:notification-target"]["detail"];

type WorkerReply =
  | { type: "open-terminal"; report: TerminalTarget & { noticeId?: string } }
  | { type: "notification-error"; error: string };

// Keep snapshots in order even while the worker is being installed.
let serverEventDelivery = Promise.resolve();

function releasePreviousFocus(target: TerminalTarget): void {
  const focused: Element | null = document.activeElement;

  if (!(focused instanceof HTMLElement)) {
    return;
  }

  if (
    focused.matches(".xterm-helper-textarea, [data-terminal-composer] textarea") &&
    isWorkspaceRoute(currentRoute(), target)
  ) {
    const pane: HTMLElement | null = focused.closest<HTMLElement>("[data-session-id]");

    if (pane?.dataset.sessionId === target.sessionId) {
      return;
    }
  }

  // Restoring the window can send focus and keys back to the previous pane.
  focused.blur();
}

export function useNotificationClick(
  requestView: ReturnType<typeof useTerminalView>["requestView"],
): void {
  useEffect(() => {
    const receive = ({ data }: MessageEvent<WorkerReply>) => {
      if (data?.type !== "open-terminal") {
        return;
      }

      const target = data.report;

      // Never transfer focus from the composer to xterm. Its Send shortcut is also Enter.
      const focusInput: boolean = !document.activeElement?.closest("[data-terminal-composer]");

      releasePreviousFocus(target);

      navigate(workspaceDestination(target, "terminal", { session: target.sessionId }));

      // App receives clicks even before login or the lazy Workbench has finished loading.
      requestView({
        ...target,
        focusInput,
        reportIds: target.noticeId ? [target.noticeId] : [],
      });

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

// Older workers expect individual notifications instead of a complete set.
const workerPath = "/notification-worker/sw.js?identity=2";

async function registerNotificationWorker(): Promise<ServiceWorker> {
  const current = await navigator.serviceWorker.register(workerPath);
  const worker = current.installing ?? current.waiting ?? current.active;

  if (!worker?.scriptURL.endsWith(workerPath) || worker.state === "redundant") {
    throw new Error("Notification worker failed to install");
  }

  if (worker.state !== "activated") {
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

  return worker;
}

export async function enableSystemNotifications() {
  if (!navigator.serviceWorker || !window.Notification) {
    throw new Error(i18n.t(($) => $.shell.notificationsUnavailable));
  }

  const permission = await Notification.requestPermission();

  if (permission !== "granted") {
    throw new Error(i18n.t(($) => $.shell.notificationsPermissionRequired));
  }

  await registerNotificationWorker();
}

export async function closeSystemNotifications(): Promise<void> {
  const current = await navigator.serviceWorker?.getRegistration("/notification-worker/");

  current?.active?.postMessage({ type: "clear-all" });
}

interface Card extends TerminalTarget {
  name: string;
  report: TerminalReport;
}

function notificationCards(
  rosters: Record<string, SessionRoster>,
  completion?: ReceivedReport,
): { reports: Set<string>; cards: Map<string, Card> } {
  const reports = new Set<string>();
  const cards = new Map<string, Card>();

  if (completion) {
    cards.set(reportKey(completion), { ...completion, report: noticeReport(completion) });
  }

  for (const [deviceId, { sessions = [], ended = [] }] of Object.entries(rosters)) {
    for (const session of [...sessions, ...ended]) {
      const { id: sessionId, workspaceId, name, status, pendingNotice } = session;

      const waiting = "state" in session && status?.state === "blocked" && !session.programVisited;

      if (!waiting && !pendingNotice) {
        continue;
      }

      const target = { deviceId, workspaceId, sessionId, name };
      const key = reportKey(target);

      // An ordinary notice stays known while covered, so uncovering it won't alert again.
      if (pendingNotice) {
        reports.add(pendingNotice.reportId);

        if (!cards.has(key)) {
          cards.set(key, { ...target, report: pendingNotice });
        }
      }

      if (waiting) {
        reports.add(status.reportId);
        cards.set(key, { ...target, report: status });
      }
    }
  }

  return { reports, cards };
}

export function useSystemNotifications(
  enabled: boolean,
  devices: readonly Device[],
  onError: (cause: unknown) => void,
): void {
  const reportError = useEffectEvent(onError);
  const previous = useRef<{ reports: Set<string>; connected: boolean }>(undefined);

  const content = useEffectEvent(({ deviceId, workspaceId, sessionId, name, report }: Card) => {
    const workspace = devices
      .find((device) => device.id === deviceId)
      ?.snapshot?.workspaces.find((workspace) => workspace.id === workspaceId);

    const title =
      report.body ||
      report.title ||
      i18n.t(($) => {
        if (report.state === "blocked") {
          return $.reports.blocked;
        }

        if (report.state === "done") {
          return $.reports.done;
        }

        return report.state === "error" ? $.reports.error : $.reports.notification;
      });

    const source = workspace ? `${workspace.name} · ${name}` : name;

    return {
      report: { deviceId, workspaceId, sessionId, noticeId: report.reportId },
      once: report.state === "done" || report.state === "error",
      title,
      body: [report.body && report.title, source, noticeTime(report.receivedAt)]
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
        .then(async (current) => {
          if (current?.active && !current.active.scriptURL.endsWith(workerPath)) {
            await registerNotificationWorker();
          } else {
            await current?.update();
          }
        })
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

    const sendCards = async (
      { status, rosters }: BrowserConnectionSnapshot,
      completion?: ReceivedReport,
    ): Promise<void> => {
      if (!rosters) {
        return;
      }

      const { reports, cards } = notificationCards(rosters, completion);
      const known = previous.current?.reports;
      const sameReports = known?.size === reports.size && [...reports].every((id) => known.has(id));

      // Another tab may replace a card even before our first successful handshake.
      const connected = status === "connected";
      const justConnected = connected && !previous.current?.connected;
      const needsSync = justConnected || !sameReports || completion !== undefined;

      if (enabled && subscribed && needsSync) {
        const worker = await registerNotificationWorker();

        if (!subscribed) {
          return;
        }

        const selected = [...cards.values()];

        const candidates = selected.filter(({ report }) => {
          if (justConnected && report.state === "blocked") {
            return true;
          }

          return !known?.has(report.reportId);
        });

        worker.postMessage({
          type: "sync",
          keep: selected.map(({ report }) => report.reportId),
          show: candidates.map(content),
        });
      }

      previous.current = { reports, connected };
    };

    const sync = (completion?: ReceivedReport): void => {
      const snapshot = browserConnection.snapshot();

      serverEventDelivery = serverEventDelivery
        .then(() => sendCards(snapshot, completion))
        .catch(failed);
    };

    const receiveEvent = ({ detail }: WindowEventMap["kiteline:event"]): void => {
      if (detail.type === "terminal.notice") {
        sync(detail);
      }
    };

    const unsubscribe = browserConnection.subscribe(sync);

    sync();

    const workerError = ({ data }: MessageEvent<WorkerReply>) => {
      if (data?.type === "notification-error") {
        failed(new Error(data.error));
      }
    };

    window.addEventListener("kiteline:connected", recovered);
    window.addEventListener("kiteline:event", receiveEvent);
    navigator.serviceWorker?.addEventListener("message", workerError);

    return () => {
      subscribed = false;
      unsubscribe();
      window.removeEventListener("kiteline:connected", recovered);
      window.removeEventListener("kiteline:event", receiveEvent);
      navigator.serviceWorker?.removeEventListener("message", workerError);
    };
  }, [enabled]);
}
