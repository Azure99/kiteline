import { terminalReminderIds } from "@kiteline/shared/protocol";
import { useCallback, useEffect, useState } from "react";
import type { DeviceSessions } from "../devices/workspace-status";
import { currentGroup, type TerminalLayout } from "./groups";
import {
  currentPath,
  currentRoute,
  type WorkspaceTarget,
  type WorkspaceTool,
} from "../lib/navigation";

// The notification worker has no page to message when it opens a new window.
function notificationEntry(): string | null {
  return new URLSearchParams(window.location.hash.slice(1)).get("notification");
}

interface TerminalViewTarget extends WorkspaceTarget {
  sessionId?: string;
  focusInput?: boolean;
  reportIds: string[];
}

export interface TerminalViewRequest extends TerminalViewTarget {
  tool?: WorkspaceTool;
}

// A workspace can reopen its saved group without a session in the URL.
export function selectedReportIds(
  target: { workspaceId: string; sessionId?: string },
  roster: DeviceSessions | undefined,
  layout?: TerminalLayout,
): string[] {
  if (!roster?.usableAsCurrent) {
    return [];
  }

  const sessionId = target.sessionId ?? (layout && currentGroup(layout)?.active);

  const session = roster.sessions.find(
    (row) => row.workspaceId === target.workspaceId && row.id === sessionId,
  );

  return session && session.viewed !== "visited" ? terminalReminderIds(session) : [];
}

export function initialTerminalView(): TerminalViewRequest | undefined {
  const route = currentRoute();

  const navigation = performance.getEntriesByType("navigation")[0] as
    | PerformanceNavigationTiming
    | undefined;

  if (
    document.hidden ||
    (document as Document & { wasDiscarded?: boolean }).wasDiscarded ||
    navigation?.type !== "navigate" ||
    route.tool !== "terminal"
  ) {
    return;
  }

  const noticeId = notificationEntry();

  return {
    deviceId: route.deviceId!,
    workspaceId: route.workspaceId!,
    sessionId: route.query.session,
    tool: route.tool,
    focusInput: noticeId !== null,
    reportIds: noticeId ? [noticeId] : [],
  };
}

export function watchTerminalViews(
  setRequest: (change: (pending?: TerminalViewRequest) => TerminalViewRequest | undefined) => void,
): () => void {
  if (notificationEntry() !== null) {
    history.replaceState(history.state, "", currentPath());
  }

  const receive = () => {
    const next = currentRoute();

    setRequest((pending) =>
      pending &&
      next.deviceId === pending.deviceId &&
      next.workspaceId === pending.workspaceId &&
      next.tool === pending.tool &&
      (!pending.sessionId || next.query.session === pending.sessionId)
        ? pending
        : undefined,
    );
  };

  const hide = () => {
    setRequest(() => undefined);
  };

  const visibility = () => {
    if (document.hidden) {
      hide();
    }
  };

  window.addEventListener("popstate", receive);
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("pagehide", hide);

  return () => {
    window.removeEventListener("popstate", receive);
    document.removeEventListener("visibilitychange", visibility);
    window.removeEventListener("pagehide", hide);
  };
}

// App owns explicit view requests through login and lazy loading. Navigation only cancels stale
// targets; TerminalArea consumes a request after confirming its visible terminal.
export function useTerminalView() {
  const [request, setRequest] = useState<TerminalViewRequest | undefined>(initialTerminalView);

  // Call after navigating: the request keeps the current tool, and navigation cancels mismatches.
  const requestView = useCallback((target: TerminalViewTarget) => {
    setRequest({ ...target, tool: currentRoute().tool });
  }, []);

  const clearRequest = useCallback((completed: TerminalViewRequest) => {
    // An older consumer must not discard a newer explicit request.
    setRequest((pending) => (pending === completed ? undefined : pending));
  }, []);

  const discardRequest = useCallback(() => setRequest(undefined), []);

  useEffect(() => watchTerminalViews(setRequest), []);

  return { request, requestView, clearRequest, discardRequest };
}
