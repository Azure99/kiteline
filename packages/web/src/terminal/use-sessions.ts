import { useEffect, useRef, useState } from "react";
import type { Session } from "@kiteline/shared/protocol";
import type { DeviceSessions } from "../devices/workspace-status";

export interface WorkspaceSessions {
  sessions: Session[];
  valid: boolean;
  refreshing: boolean;
  busy: boolean;
  available: boolean;
  operationError?: unknown;
  clearOperationError(): void;
  refresh(): Promise<void>;
  create(shortcutId?: string): Promise<Session | undefined>;
  change(kind: "rename" | "end", sessionId: string, name: string): Promise<boolean>;
  dismissOperationError(error: unknown): void;
}

export function useSessions(
  deviceSessions: DeviceSessions | undefined,
  workspaceId: string,
  { visible }: { visible: boolean },
): WorkspaceSessions {
  const [operationError, setOperationError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const source = deviceSessions?.read;

  useEffect(() => {
    alive.current = true;

    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (visible) {
      return source?.observeVisible();
    }
  }, [source, visible]);

  async function create(shortcutId?: string): Promise<Session | undefined> {
    if (!source) {
      return;
    }

    setBusy(true);
    setOperationError(undefined);
    const result = await source.createSession(workspaceId, shortcutId);

    if (!alive.current) {
      return;
    }

    setOperationError(result.error);
    setBusy(false);

    return result.session;
  }

  async function change(kind: "rename" | "end", sessionId: string, name: string): Promise<boolean> {
    if (!source) {
      return false;
    }

    setBusy(true);
    setOperationError(undefined);
    try {
      const mutation = kind === "rename" ? { kind, sessionId, name } : { kind, sessionId };

      await source.changeSession(workspaceId, mutation);

      return alive.current;
    } catch (error) {
      if (alive.current) {
        setOperationError(error);
      }
    } finally {
      if (alive.current) {
        setBusy(false);
      }
    }

    return false;
  }

  return {
    sessions:
      deviceSessions?.sessions.filter((session) => session.workspaceId === workspaceId) ?? [],
    valid: deviceSessions?.valid ?? false,
    refreshing: deviceSessions?.snapshot?.busy ?? false,
    busy,
    available: source !== undefined,
    operationError,
    clearOperationError: () => setOperationError(undefined),
    refresh: async (): Promise<void> => {
      setOperationError(undefined);
      await source?.handle.refresh();
    },
    create,
    change,
    dismissOperationError: (error: unknown): void => {
      setOperationError((current: unknown) => (current === error ? undefined : current));
    },
  };
}
