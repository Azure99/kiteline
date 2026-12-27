import { useEffect, useRef, useState } from "react";
import type { Session, SessionRow } from "@kiteline/shared/protocol";
import { unconfirmedTerminalCreation } from "@kiteline/shared/protocol/client";
import type { DeviceSessions } from "../devices/workspace-status";
import { browserConnection, type BrowserConnection } from "../lib/browser-connection";
import type { WorkspaceTarget } from "../lib/navigation";
import { requestOnRecovery } from "../lib/recovery-request";

export interface SessionCreation {
  sessionId?: string;
  error?: unknown;
}

export async function createSession(
  connection: BrowserConnection,
  { deviceId, workspaceId }: WorkspaceTarget,
  shortcutId?: string,
): Promise<SessionCreation> {
  try {
    const session: Session = await connection.sessionRpc(deviceId, "sessions.create", {
      workspaceId,
      shortcutId,
    });

    return { sessionId: session.id };
  } catch (error) {
    return { sessionId: unconfirmedTerminalCreation(error)?.sessionId, error };
  }
}

export interface WorkspaceSessions {
  sessions: SessionRow[];
  valid: boolean;
  refreshing: boolean;
  busy: boolean;
  refreshError?: unknown;
  dismissRefreshError(): void;
  operationError?: unknown;
  clearOperationError(): void;
  refresh(): Promise<void>;
  create(shortcutId?: string): Promise<string | undefined>;
  change(kind: "rename" | "end", sessionId: string, name: string): Promise<boolean>;
  dismissOperationError(error: unknown): void;
}

export function useSessions(
  deviceSessions: DeviceSessions | undefined,
  { deviceId, workspaceId }: WorkspaceTarget,
): WorkspaceSessions {
  const [operationError, setOperationError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<unknown>();

  useEffect(() => {
    alive.current = true;

    return () => {
      alive.current = false;
    };
  }, []);

  async function create(shortcutId?: string): Promise<string | undefined> {
    setBusy(true);
    setOperationError(undefined);

    const result: SessionCreation = await createSession(
      browserConnection,
      { deviceId, workspaceId },
      shortcutId,
    );

    if (!alive.current) {
      return;
    }

    setBusy(false);
    setOperationError(result.error);

    return result.sessionId;
  }

  async function change(kind: "rename" | "end", sessionId: string, name: string): Promise<boolean> {
    setBusy(true);
    setOperationError(undefined);
    try {
      if (kind === "rename") {
        await browserConnection.sessionRpc(deviceId, "sessions.rename", {
          workspaceId,
          sessionId,
          name,
        });
      } else {
        await browserConnection.sessionRpc(deviceId, "sessions.end", { workspaceId, sessionId });
      }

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
    refreshing,
    busy,

    operationError,
    clearOperationError: () => setOperationError(undefined),
    refreshError,
    dismissRefreshError: () => setRefreshError(undefined),
    refresh: async (): Promise<void> => {
      setRefreshError(undefined);
      setRefreshing(true);
      let requestSignal: AbortSignal | undefined;

      try {
        await requestOnRecovery({
          request: (signal) => {
            requestSignal = signal;

            return browserConnection.sessionRpc(deviceId, "sessions.list", {}, signal);
          },
        });
      } catch (error) {
        if (!requestSignal?.aborted) {
          setRefreshError(error);
        }
      } finally {
        setRefreshing(false);
      }
    },
    create,
    change,
    dismissOperationError: (error: unknown): void => {
      setOperationError((current: unknown) => (current === error ? undefined : current));
    },
  };
}
