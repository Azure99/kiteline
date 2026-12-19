import { useEffect, useRef, useState } from "react";
import type { Session, SnapshotResult, TerminalEndedResult } from "@kiteline/shared/protocol";
import { unconfirmedTerminalCreation } from "@kiteline/shared/protocol/client";
import type { DeviceSessions, SessionCreation } from "../devices/workspace-status";
import { ApiError, rpc } from "../lib/api";
import type { WorkspaceTarget } from "../lib/navigation";
import type { DisplayState, TerminalTarget } from "./display";
import { isConnectionInterruption } from "./reconnection";

export type EndResultCheck =
  | { reason: "checking" }
  | { reason: "missing" }
  | { reason: "active" }
  | { reason: "failed"; error: unknown }
  | TerminalEndedResult;

export async function readEndResult({
  deviceId,
  workspaceId,
  sessionId,
}: TerminalTarget): Promise<EndResultCheck> {
  try {
    const result: SnapshotResult = await rpc(deviceId, "sessions.snapshot", {
      workspaceId,
      sessionId,
      attrs: true,
    });

    return result.reason === "ended" ? result : { reason: "active" };
  } catch (error) {
    if (error instanceof ApiError && error.outcome === "failed" && error.code === "not_found") {
      return { reason: "missing" };
    }

    return { reason: "failed", error };
  }
}

export interface CheckedSessionCreation extends SessionCreation {
  endResultTarget?: TerminalTarget;
}

type FirstAttachment = "consumed" | (() => Promise<void>);

export class CreatedSessionChecks {
  private readonly awaitingAttachment = new Set<string>();
  // A list refresh can expose a starting session before the create reply identifies it.
  private earlyAttachments?: Map<string, FirstAttachment>;

  async trackCreation(
    target: WorkspaceTarget,
    pending: Promise<SessionCreation>,
  ): Promise<CheckedSessionCreation> {
    const early = new Map<string, FirstAttachment>();

    this.earlyAttachments = early;
    const result: SessionCreation = await pending;

    this.earlyAttachments = undefined;

    const sessionId: string | undefined =
      result.session?.id ?? unconfirmedTerminalCreation(result.error)?.sessionId;

    if (!sessionId) {
      return result;
    }

    const earlyAttachment: FirstAttachment | undefined = early.get(sessionId);

    if (typeof earlyAttachment === "function") {
      void earlyAttachment();
    } else if (!result.session) {
      return { ...result, endResultTarget: { ...target, sessionId } };
    } else if (!earlyAttachment) {
      this.awaitingAttachment.add(sessionId);
    }

    return result;
  }

  readonly recordFirstAttachmentAndCheckEnd = (
    sessionId: string,
    state: DisplayState,
    checkEndResult: () => Promise<void>,
  ): void => {
    if (state.status === "connecting" || isConnectionInterruption(state)) {
      return;
    }

    const error: unknown = state.status === "error" ? state.error : undefined;

    const needsCheck: boolean =
      error instanceof ApiError && (error.code === "busy" || error.code === "not_found");

    if (this.awaitingAttachment.delete(sessionId)) {
      if (needsCheck) {
        void checkEndResult();
      }
    } else if (this.earlyAttachments && !this.earlyAttachments.has(sessionId)) {
      this.earlyAttachments.set(sessionId, needsCheck ? checkEndResult : "consumed");
    }
  };

  forgetSession(sessionId: string): void {
    this.awaitingAttachment.delete(sessionId);
    this.earlyAttachments?.set(sessionId, "consumed");
  }
}

interface OperationFailure {
  error: unknown;
  endResult?: EndResultCheck;
}

export interface WorkspaceSessions {
  sessions: Session[];
  valid: boolean;
  refreshing: boolean;
  busy: boolean;
  available: boolean;
  operationError?: unknown;
  endResult?: EndResultCheck;
  creationChecks: CreatedSessionChecks;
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
  const [failure, setFailure] = useState<OperationFailure>();
  const [creationChecks] = useState((): CreatedSessionChecks => new CreatedSessionChecks());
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
    setFailure(undefined);

    const result: CheckedSessionCreation = await creationChecks.trackCreation(
      { deviceId: source.deviceId, workspaceId },
      source.createSession(workspaceId, shortcutId),
    );

    if (!alive.current) {
      return;
    }

    setBusy(false);

    if (result.endResultTarget) {
      const pending: OperationFailure = { error: result.error, endResult: { reason: "checking" } };

      setFailure(pending);

      void readEndResult(result.endResultTarget).then((endResult: EndResultCheck): void => {
        setFailure((current) =>
          current === pending ? { error: result.error, endResult } : current,
        );
      });
    } else if (result.error !== undefined) {
      setFailure({ error: result.error });
    }

    return result.session;
  }

  async function change(kind: "rename" | "end", sessionId: string, name: string): Promise<boolean> {
    if (!source) {
      return false;
    }

    setBusy(true);
    setFailure(undefined);
    try {
      const mutation = kind === "rename" ? { kind, sessionId, name } : { kind, sessionId };

      await source.changeSession(workspaceId, mutation);

      return alive.current;
    } catch (error) {
      if (alive.current) {
        setFailure({ error });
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
    operationError: failure?.error,
    endResult: failure?.endResult,
    creationChecks,
    clearOperationError: () => setFailure(undefined),
    refresh: async (): Promise<void> => {
      setFailure(undefined);
      await source?.handle.refresh();
    },
    create,
    change,
    dismissOperationError: (error: unknown): void => {
      setFailure((current) => (current?.error === error ? undefined : current));
    },
  };
}
