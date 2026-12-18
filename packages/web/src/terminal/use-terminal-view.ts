import { useCallback, useEffect, useState } from "react";
import { currentRoute, type WorkspaceTarget, type WorkspaceTool } from "../lib/navigation";
import { TerminalActivations } from "./terminal-activation";

interface TerminalViewTarget extends WorkspaceTarget {
  sessionId?: string;
}

export interface TerminalViewRequest extends TerminalViewTarget {
  tool?: WorkspaceTool;
}

export function initialTerminalView() {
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

  return {
    deviceId: route.deviceId!,
    workspaceId: route.workspaceId!,
    sessionId: route.query.session,
    tool: route.tool,
  };
}

export function watchTerminalViews(
  setRequest: (change: (pending?: TerminalViewRequest) => TerminalViewRequest | undefined) => void,
  activations: TerminalActivations,
): () => void {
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
    activations.hide();
  };

  const visibility = () => {
    if (document.hidden) {
      hide();
    }
  };

  const recovered = (): void => {
    if (!document.hidden) {
      activations.confirmVisible();
    }
  };

  window.addEventListener("popstate", receive);
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("pagehide", hide);
  window.addEventListener("kiteline:connected", recovered);

  return () => {
    window.removeEventListener("popstate", receive);
    document.removeEventListener("visibilitychange", visibility);
    window.removeEventListener("pagehide", hide);
    window.removeEventListener("kiteline:connected", recovered);
  };
}

// App owns explicit view requests through login and lazy loading. Navigation only cancels stale
// targets; TerminalArea consumes a request after confirming its visible terminal.
export function useTerminalView() {
  const [request, setRequest] = useState<TerminalViewRequest | undefined>(initialTerminalView);
  const [activations] = useState(() => new TerminalActivations());

  // Call after navigating: the request keeps the current tool, and navigation cancels mismatches.
  const requestView = useCallback((target: TerminalViewTarget) => {
    setRequest({ ...target, tool: currentRoute().tool });
  }, []);

  const clearRequest = useCallback((completed: TerminalViewRequest) => {
    // An older consumer must not discard a newer explicit request.
    setRequest((pending) => (pending === completed ? undefined : pending));
  }, []);

  const discardRequest = useCallback(() => setRequest(undefined), []);

  useEffect(() => watchTerminalViews(setRequest, activations), [activations]);

  return { request, requestView, clearRequest, discardRequest, activations };
}
