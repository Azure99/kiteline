import { useTranslation } from "react-i18next";
import { DeviceOfflineNotice } from "../devices/agent-release-notice";
import { SessionListError } from "../devices/session-list-error";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import {
  terminalReminderIds,
  type Device,
  type EndedSession,
  type SessionRow,
  type Workspace,
} from "@kiteline/shared/protocol";
import { FocusCycleButton } from "../components/focus-cycle-button";
import { Button } from "../components/ui/button";
import type { TerminalActions, TerminalCapabilities } from "./terminal-view";
import { TerminalSettings } from "./settings";
import {
  currentRoute,
  isWorkspaceRoute,
  updateWorkspaceQuery,
  useRoute,
  type NavigationOptions,
} from "../lib/navigation";
import { canHover } from "../lib/use-can-hover";
import { useMobile } from "../lib/use-mobile";
import { useSessions } from "./use-sessions";
import type { SessionAvailability } from "./screens";
import type { TerminalTarget } from "./display";
import { useRead } from "../lib/use-read";
import { CopyDraft, DraftSaveWarning } from "../workspace/review-draft";
import { useComposeDraft } from "./compose";
import { EndResultStatus, FinalScreen, readEndResult, type EndResultCheck } from "./end-result";
import {
  currentGroup,
  emptyLayout,
  selectSession,
  closeSession,
  moveSession,
  retainSessions,
  members as groupMembers,
  groupFor,
  placeCreatedSession,
  arrangeGroup,
  resizeSplit,
  showGroup,
  type MemberPosition,
  type SplitDirection,
  type TerminalLayout,
} from "./groups";
import { SplitPanes } from "./split-panes";
import {
  SessionObjectMenu,
  SessionSubmenu,
  type TerminalCommand,
  type SessionMenuProps,
} from "./session-menu";
import { TerminalMenu } from "./terminal-menu";
import { SessionPicker, NewSessionButtons, type SessionPickerVariant } from "./session-controls";
import { SessionDialog, type SessionAction } from "./session-dialog";
import { GroupTabs, useTerminalDrag } from "./group-tabs";
import { ApplicationTitle } from "./application-title";
import type { useTerminalFocus } from "./use-terminal-focus";
import type { RecordTerminalView, ReportTarget } from "./reports";
import type { CliAttachTarget } from "../cli/cli-dialog";
import { fileNavigationView } from "../files/navigation";
import type { WorkspaceRecord } from "../workspace/memory";
import type { TerminalViewRequest, useTerminalView } from "./use-terminal-view";
import { needsAttention, type DeviceSessions } from "../devices/workspace-status";

interface PendingFocus {
  id?: string;
  epoch: number;
  menuClosed: boolean;
  fitOnly?: boolean;
  inputKey?: string;
}

export interface TerminalSelection {
  mobile: boolean;
  sessionId?: string;
}

export function TerminalArea({
  memory,
  device,
  workspace,
  visible,
  initialLayout,
  terminalSelection,
  onLayout,
  onReportInput,
  onTerminalView,
  terminalView,
  focusMode,
  onCliAttach,
  onSelectTerminal,
  uploadDialogOpen,
  deviceSessions,
}: {
  memory: WorkspaceRecord;
  device: Device;
  workspace: Workspace;
  visible: boolean;
  initialLayout?: TerminalLayout;
  terminalSelection: RefObject<TerminalSelection>;
  onLayout(layout: TerminalLayout): void;
  onReportInput(report: ReportTarget): void;
  onTerminalView: RecordTerminalView;
  terminalView: ReturnType<typeof useTerminalView>;
  focusMode: ReturnType<typeof useTerminalFocus>;
  onCliAttach(target: CliAttachTarget): void;
  onSelectTerminal(): void;
  uploadDialogOpen: boolean;
  deviceSessions?: DeviceSessions;
}): ReactNode {
  const { t } = useTranslation();
  const remote = useSessions(deviceSessions, { deviceId: device.id, workspaceId: workspace.id });

  const mobile = useMobile();
  const route = useRoute();
  const routeSession = route.query.session ?? null;
  const [layout, setLayout] = useState(() => initialLayout ?? emptyLayout());

  const [mobileSession, setMobileSession] = useState(
    () => route.query.session ?? currentGroup(layout)?.active,
  );

  const lastRouteSession = useRef<string | null | undefined>(undefined);
  const { request: viewRequest, clearRequest } = terminalView;
  const lastViewRequest = useRef<TerminalViewRequest>(undefined);
  const lastTool = useRef<string | undefined>(undefined);
  // A later selection prevents a pending create from taking over that region.
  const selectionEpoch = useRef(0);
  const revealRequest = useRef<string>(undefined);
  const displays = useRef(new Map<string, TerminalActions>());

  const [pendingFocus, setPendingFocus] = useState<PendingFocus>();
  const [mainSearchHost, setMainSearchHost] = useState<HTMLDivElement | null>(null);
  const [capabilities, setCapabilities] = useState<Record<string, TerminalCapabilities>>({});
  const [opened, setOpened] = useState(() => new Set(memory.terminalScreens.keys()));
  const [settings, setSettings] = useState(false);
  const [action, setAction] = useState<SessionAction>();
  const group = currentGroup(layout);
  const selected = mobile ? mobileSession : group?.active;
  const sessions = remote.sessions;

  const find = (id?: string) => sessions.find((session) => session.id === id);
  const retainedIds = new Set([...sessions.map((session) => session.id), ...opened]);
  const groups = remote.valid ? retainSessions(layout, retainedIds).groups : layout.groups;
  const shownGroup = groups.find((item) => item.id === group?.id);
  const members = shownGroup ? groupMembers(shownGroup) : [];

  const ended: Map<string, EndedSession> = new Map(
    deviceSessions?.ended?.map((session) => [session.id, session]),
  );

  const listedTarget = routeSession ? find(routeSession) : undefined;
  const targetKnown = !!routeSession && (!!listedTarget || opened.has(routeSession));
  const targetPending = !!routeSession && (!targetKnown || selected !== routeSession);
  const targetMissing = remote.valid && !targetKnown;
  let visibleIds: string[];

  if (!visible || targetPending) {
    visibleIds = [];
  } else if (mobile) {
    visibleIds = selected ? [selected] : [];
  } else {
    visibleIds = members.filter((id) => !group?.maximized || id === selected);
  }

  const searchOpen =
    !!selected && visibleIds.includes(selected) && !!capabilities[selected]?.searchOpen;

  useLayoutEffect(() => {
    setOpened((old) =>
      visibleIds.every((id) => old.has(id)) ? old : new Set([...old, ...visibleIds]),
    );
  }, [visibleIds]);

  const [pageVisible, setPageVisible] = useState(() => !document.hidden);

  useEffect(() => {
    const change = () => setPageVisible(!document.hidden);
    const hide = () => setPageVisible(false);

    document.addEventListener("visibilitychange", change);
    window.addEventListener("pageshow", change);
    window.addEventListener("pagehide", hide);

    return () => {
      document.removeEventListener("visibilitychange", change);
      window.removeEventListener("pageshow", change);
      window.removeEventListener("pagehide", hide);
    };
  }, []);

  function availableSession(id?: string): SessionRow | undefined {
    // A valid HTTP roster may confirm the entry before the event socket connects.
    if (!remote.valid || device.status !== "online") {
      return;
    }

    const session = find(id);

    return session?.webStatus === "available" ? session : undefined;
  }

  const visibleRequest = pageVisible && visible ? viewRequest : undefined;

  const entryRequest =
    visibleRequest?.deviceId === device.id &&
    visibleRequest.workspaceId === workspace.id &&
    visibleRequest.tool === route.tool
      ? visibleRequest
      : undefined;

  const requestedId = entryRequest?.sessionId ?? selected;

  const visibleSession =
    pageVisible && visible && !targetPending ? availableSession(selected) : undefined;

  const enabled = device.status === "online" && !remote.busy;

  function name(id: string): string {
    return find(id)?.name ?? ended.get(id)?.name ?? memory.terminalScreens.get(id)?.name ?? id;
  }

  function availability(id: string): SessionAvailability | undefined {
    const session: SessionRow | undefined = find(id);

    if (!remote.valid) {
      return session?.webStatus;
    }

    if (session?.state === "ended" || ended.has(id)) {
      return "ended";
    }

    return session?.webStatus ?? "missing";
  }

  useEffect(() => {
    onLayout(layout);
  }, [layout, onLayout]);

  useEffect(() => {
    if (!remote.valid) {
      return;
    }

    const kept = new Set([...sessions.map((session) => session.id), ...opened]);

    setLayout((old) => retainSessions(old, kept));
  }, [sessions, remote.valid, opened]);

  const publishSelection = useCallback(
    (id: string | undefined, options?: NavigationOptions) => {
      lastRouteSession.current = id ?? null;
      const target = { deviceId: device.id, workspaceId: workspace.id };

      updateWorkspaceQuery(target, { session: id }, { ...fileNavigationView(memory), ...options });
    },
    [device.id, workspace.id, memory],
  );

  const commitSelection = useCallback(
    (id: string | undefined, { reveal }: { reveal?: "show" | "clear" } = {}) => {
      selectionEpoch.current++;
      if (reveal === "clear") {
        revealRequest.current = undefined;
      } else if (reveal === "show" && !mobile) {
        revealRequest.current = id;
      }

      if (mobile) {
        setMobileSession(id);
      } else {
        setLayout((old) => (id ? selectSession(old, id) : { ...old, current: undefined }));
      }
    },
    [mobile],
  );

  const selectAndPublish = useCallback(
    (id: string | undefined, reveal?: "show" | "clear", options?: NavigationOptions) => {
      commitSelection(id, { reveal });
      publishSelection(id, options);
    },
    [commitSelection, publishSelection],
  );

  useLayoutEffect(() => {
    const before = terminalSelection.current;

    terminalSelection.current = { mobile, sessionId: selected };
    if (before.mobile === mobile) {
      return;
    }

    // An explicit unresolved route remains authoritative during the handoff.
    if (routeSession && (!targetKnown || lastRouteSession.current !== routeSession)) {
      return;
    }

    selectAndPublish(before.sessionId, "show", { replace: true });
  }, [terminalSelection, mobile, selected, routeSession, targetKnown, selectAndPublish]);

  useLayoutEffect(() => {
    // An explicit entry can reveal the same route again; local choices activate without requests.
    const viewChanged = viewRequest !== undefined && lastViewRequest.current !== viewRequest;

    lastViewRequest.current = viewRequest;
    if (!remote.valid && !targetKnown) {
      return;
    }

    // Mobile selection and desktop groups share the URL, not their layout state.
    const returning = route.tool === "terminal" && lastTool.current !== "terminal";

    lastTool.current = route.tool;
    if (returning && !routeSession && selected) {
      publishSelection(selected, { replace: true });

      return;
    }

    if (lastRouteSession.current === routeSession && !viewChanged) {
      return;
    }

    const previous = lastRouteSession.current;

    if (routeSession) {
      if (!targetKnown) {
        return;
      }

      lastRouteSession.current = routeSession;
      commitSelection(routeSession, { reveal: "show" });

      // When the first roster arrives late, keep only the focus still pending for this choice.
      if (!viewChanged && entryRequest?.sessionId === routeSession) {
        const epoch = selectionEpoch.current;

        setPendingFocus((pending) =>
          pending?.id === routeSession ? { ...pending, epoch } : pending,
        );
      }
    } else {
      lastRouteSession.current = routeSession;
      if (route.tool === "terminal" && previous !== undefined) {
        commitSelection(undefined);
      }
    }
  }, [
    routeSession,
    viewRequest,
    entryRequest,
    mobile,
    route.tool,
    selected,
    remote.valid,
    sessions,
    targetKnown,
    commitSelection,
    publishSelection,
    opened,
  ]);

  function recordVisit(id: string, reportIds: string[]): void {
    onTerminalView(
      { deviceId: device.id, workspaceId: workspace.id, sessionId: id },
      reportIds,
      "visited",
    );
  }

  function visitNow(id: string): void {
    const session = availableSession(id);

    if (session) {
      recordVisit(id, session.viewed === "visited" ? [] : terminalReminderIds(session));
    }
  }

  const visitRequested = useEffectEvent(recordVisit);
  const focusedSession = deviceSessions?.usableAsCurrent ? visibleSession : undefined;

  const reportSeen = useEffectEvent((): void => {
    if (!focusedSession || !needsAttention(focusedSession)) {
      return;
    }

    if (!document.hasFocus() || document.hidden) {
      return;
    }

    const active = document.activeElement;
    const pane = active?.closest("[data-session-id]");

    if (pane?.getAttribute("data-session-id") !== focusedSession.id) {
      if (route.tool !== "terminal" || active !== document.body) {
        return;
      }
    }

    onTerminalView(
      { deviceId: device.id, workspaceId: workspace.id, sessionId: focusedSession.id },
      terminalReminderIds(focusedSession),
      "seen",
    );
  });

  useEffect(() => {
    reportSeen();
    const check = (): void => reportSeen();

    window.addEventListener("focus", check);
    document.addEventListener("focusin", check);

    return () => {
      window.removeEventListener("focus", check);
      document.removeEventListener("focusin", check);
    };
  }, [focusedSession, pageVisible]);

  // Arm input once for this request. Waiting for a usable roster only delays the visit.
  useLayoutEffect(() => {
    if (!entryRequest || !requestedId) {
      return;
    }

    setPendingFocus({
      id: requestedId,
      epoch: selectionEpoch.current,
      menuClosed: true,
      fitOnly: !entryRequest.focusInput,
      inputKey: entryRequest.focusInput && canHover() ? requestedId : undefined,
    });
  }, [entryRequest, requestedId]);

  useLayoutEffect(() => {
    if (!entryRequest || !requestedId) {
      return;
    }

    if (requestedId === routeSession && remote.valid && !listedTarget) {
      clearRequest(entryRequest);
      setPendingFocus((pending) => (pending?.id === requestedId ? undefined : pending));

      return;
    }

    if (requestedId === visibleSession?.id) {
      visitRequested(requestedId, entryRequest.reportIds);
      clearRequest(entryRequest);
    }
  }, [
    entryRequest,
    requestedId,
    visibleSession,
    clearRequest,
    routeSession,
    remote.valid,
    listedTarget,
  ]);

  const register = useCallback((id: string, value: TerminalActions | null) => {
    if (value) {
      displays.current.set(id, value);
    } else {
      displays.current.delete(id);
    }
  }, []);

  const reportCapabilities = useCallback((id: string, value: TerminalCapabilities | undefined) => {
    setCapabilities((old) => {
      const previous = old[id];

      if (
        previous?.inputAvailable === value?.inputAvailable &&
        previous?.hasTerminal === value?.hasTerminal &&
        previous?.unavailable === value?.unavailable &&
        previous?.title === value?.title &&
        previous?.searchOpen === value?.searchOpen
      ) {
        return old;
      }

      const next = { ...old };

      if (value === undefined) {
        delete next[id];
      } else {
        next[id] = value;
      }

      return next;
    });
  }, []);

  const entry = useRef<HTMLTextAreaElement>(null);
  const onEntrySent = useRef<(() => void) | undefined>(undefined);
  const [composing, setComposing] = useState(false);
  const entrySession = pendingFocus?.id;
  const connection = entrySession ? capabilities[entrySession] : undefined;

  const inputKey: string | undefined = pendingFocus?.inputKey;
  const waitingForCreation: boolean = entrySession === undefined;

  const captureTyping: boolean =
    !!inputKey &&
    !uploadDialogOpen &&
    visible &&
    pageVisible &&
    (waitingForCreation || (entrySession === selected && !targetPending));

  const warnUnsent = useEffectEvent((): void => {
    window.alert(t(($) => $.terminal.entryInterrupted));
  });

  // A direct jump can reach a new workspace before xterm has even loaded. Keep the
  // native IME on this selection until the first ready frame, never across a retry.
  useLayoutEffect(() => {
    const editor = entry.current;

    if (!editor) {
      return;
    }

    editor.setAttribute("virtualkeyboardpolicy", "manual");
    editor.focus({ preventScroll: true });

    return () => {
      onEntrySent.current = undefined;
      if (editor.value) {
        warnUnsent();
      }
    };
  }, [captureTyping, inputKey]);

  useLayoutEffect(() => {
    if (!pendingFocus) {
      return;
    }

    if (!visible || !pageVisible || selectionEpoch.current !== pendingFocus.epoch) {
      // The first roster may already have moved this request to the new selection.
      setPendingFocus((current) => (current === pendingFocus ? undefined : current));

      return;
    }

    if (
      !entrySession ||
      routeSession !== entrySession ||
      !pendingFocus.menuClosed ||
      targetPending ||
      selected !== entrySession
    ) {
      return;
    }

    if (connection?.unavailable || device.status !== "online") {
      // An explicit entry can still fit on first display. Never hold typed text across a retry.
      if (!pendingFocus.fitOnly) {
        setPendingFocus(undefined);
      }

      return;
    }

    if (uploadDialogOpen || !connection?.inputAvailable || composing) {
      return;
    }

    const display = displays.current.get(entrySession);

    if (!display) {
      return;
    }

    const editor = entry.current;

    setPendingFocus(undefined);

    const entered = display.enter({
      focus: !pendingFocus.fitOnly,
      text: editor?.value ?? "",
      onSent: onEntrySent.current,
    });

    if (entered && editor) {
      editor.value = "";
    }
  }, [
    pendingFocus,
    visible,
    pageVisible,
    routeSession,
    targetPending,
    selected,
    entrySession,
    connection,
    device.status,
    uploadDialogOpen,
    composing,
  ]);

  useEffect(() => {
    if (!pendingFocus) {
      return;
    }

    const cancel = (event: Event): void => {
      if (event.target !== entry.current) {
        setPendingFocus(undefined);
      }
    };

    document.addEventListener("pointerdown", cancel, true);
    document.addEventListener("keydown", cancel, true);
    window.addEventListener("blur", cancel);

    return () => {
      document.removeEventListener("pointerdown", cancel, true);
      document.removeEventListener("keydown", cancel, true);
      window.removeEventListener("blur", cancel);
    };
  }, [pendingFocus]);

  function applyUserLayout(next: TerminalLayout) {
    selectionEpoch.current++;
    setLayout(next);
    const nextSelected = currentGroup(next)?.active;

    publishSelection(nextSelected);
    if (nextSelected && nextSelected !== selected) {
      terminalView.discardRequest();
    }
  }

  function choose(
    id: string,
    { menu = "closed", focus = true }: { menu?: "closed" | "closing"; focus?: boolean } = {},
  ): void {
    if (!find(id) && !opened.has(id)) {
      return;
    }

    onSelectTerminal();
    visitNow(id);
    selectAndPublish(id, "show");
    terminalView.discardRequest();

    setPendingFocus(
      focus ? { id, epoch: selectionEpoch.current, menuClosed: menu === "closed" } : undefined,
    );
  }

  function selectPane(id: string, source: "focus" | "interaction"): void {
    if (selected !== id) {
      selectAndPublish(id, "clear", { replace: true });
    } else if (source === "interaction") {
      // Returning to the same pane also supersedes a pending creation.
      selectionEpoch.current++;
    }

    if (source === "interaction") {
      visitNow(id);
    }
  }

  function input(id: string): void {
    visitNow(id);
    const pending = find(id)?.pendingNotice;

    if (pending) {
      onReportInput({
        deviceId: device.id,
        workspaceId: workspace.id,
        sessionId: id,
        noticeId: pending.reportId,
      });
    }
  }

  function close(id: string): void {
    memory.terminalScreens.get(id)?.screens.dispose();
    memory.terminalScreens.delete(id);

    setOpened((old) => {
      const next = new Set(old);

      next.delete(id);

      return next;
    });

    if (mobile) {
      if (selected === id) {
        selectAndPublish(undefined);
      }

      return;
    }

    applyUserLayout(closeSession(layout, id));
  }

  function move(id: string, target?: string, position?: MemberPosition) {
    applyUserLayout(moveSession(layout, id, target, position));
  }

  const drag = useTerminalDrag(move);

  async function create({
    shortcutId,
    split,
  }: {
    shortcutId?: string;
    split?: { groupId: string; anchor: string; direction: SplitDirection };
  } = {}): Promise<void> {
    const intent: number = selectionEpoch.current;

    // Keep the same editor when the creation receipt supplies the session ID.
    const focusRequest: PendingFocus = {
      epoch: intent,
      menuClosed: true,
      inputKey: canHover() ? "creating" : undefined,
    };

    setPendingFocus(focusRequest);

    const sessionId: string | undefined = await remote.create(shortcutId);

    if (!sessionId) {
      setPendingFocus((pending) => (pending === focusRequest ? undefined : pending));

      return;
    }

    const current = currentRoute();

    const activate =
      selectionEpoch.current === intent &&
      (!isWorkspaceRoute(current, { deviceId: device.id, workspaceId: workspace.id }) ||
        (current.query.session ?? null) === routeSession);

    // Even an unconfirmed or already finished command can have an ID and no active row.
    setOpened((previous) => new Set([...previous, sessionId]));
    if (!mobile) {
      setLayout((old) => placeCreatedSession(old, sessionId, { activate, split }));
    }

    if (!activate) {
      setPendingFocus((pending) => (pending === focusRequest ? undefined : pending));

      return;
    }

    onSelectTerminal();
    if (mobile) {
      selectAndPublish(sessionId);
    } else {
      publishSelection(sessionId);
    }

    terminalView.discardRequest();
    const epoch = selectionEpoch.current;

    setPendingFocus((pending) =>
      pending === focusRequest ? { ...pending, id: sessionId, epoch } : pending,
    );
  }

  function createSplit(id: string | undefined, direction: SplitDirection) {
    const owner = id ? groupFor(layout, id) : undefined;

    void create({ split: owner && id ? { groupId: owner.id, anchor: id, direction } : undefined });
  }

  function command(kind: TerminalCommand, id: string): void {
    const display = displays.current.get(id);

    if (kind === "redraw") {
      display?.redraw();
    } else if (kind === "larger" || kind === "smaller") {
      display?.fontSize(kind === "larger" ? 1 : -1);
    } else if (kind === "close") {
      close(id);
    } else {
      const session = find(id);

      if (!session) {
        return;
      }

      if (kind === "attach") {
        onCliAttach({ deviceId: device.id, workspace, session });
      } else {
        remote.clearOperationError();
        setAction({ kind, session });
      }
    }
  }

  function menuProps(id: string): SessionMenuProps {
    return {
      id,
      session: find(id),
      targetName: name(id),
      targetTitle: capabilities[id]?.title,
      layout,
      mutationDisabled: !enabled,
      mobile,
      canClose: mobile ? id === selected : !!groupFor(layout, id),
      label: t(($) => $.common.actionsNamed, { name: name(id) }),
      onCommand: command,
      onMove: move,
    };
  }

  function objectMenu(id: string, trigger: ReactElement) {
    return <SessionObjectMenu {...menuProps(id)}>{trigger}</SessionObjectMenu>;
  }

  function reported(id: string): boolean {
    const session = find(id);

    if (!deviceSessions?.usableAsCurrent || !session || session.state === "ended") {
      return false;
    }

    return needsAttention(session);
  }

  function picker(variant: SessionPickerVariant, menu: "closed" | "closing"): ReactElement {
    return (
      <SessionPicker
        variant={variant}
        sessions={sessions}
        selected={targetPending ? undefined : selected}
        groups={mobile ? [] : layout.groups}
        retained={[...opened]}
        ended={ended}
        reported={reported}
        name={name}
        onShowGroup={
          mobile ? undefined : (id, shown) => applyUserLayout(showGroup(layout, id, shown))
        }
        refreshDisabled={device.status !== "online" || remote.refreshing}
        onRefresh={() => void remote.refresh()}
        onSelect={(id) => choose(id, { menu })}
        onSelectionComplete={() =>
          setPendingFocus((pending) => (pending ? { ...pending, menuClosed: true } : undefined))
        }
        objectMenu={(id) => <SessionSubmenu {...menuProps(id)} />}
      />
    );
  }

  function newButtons(showLabel = false) {
    return (
      <NewSessionButtons
        showLabel={showLabel}
        disabled={!enabled}
        shortcuts={device.snapshot?.shortcuts ?? []}
        onCreate={(shortcutId) => void create({ shortcutId })}
      />
    );
  }

  const deviceNotice: ReactElement = <DeviceOfflineNotice device={device} />;

  const sessionNotice = (
    <>
      {remote.refreshError !== undefined && (
        <div
          role="alert"
          className="workbench-notice flex shrink-0 items-start gap-2 bg-danger-soft px-3 py-2 text-sm text-destructive"
        >
          <SessionListError
            describeList
            error={remote.refreshError}
            onDismiss={remote.dismissRefreshError}
          />
        </div>
      )}
      {remote.operationError !== undefined && !action && (
        <div
          role="alert"
          className="workbench-notice flex shrink-0 items-start gap-2 bg-danger-soft px-3 py-2 text-sm text-destructive"
        >
          <SessionListError
            error={remote.operationError}
            onDismiss={remote.dismissOperationError}
          />
        </div>
      )}
    </>
  );

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {captureTyping && (
        <textarea
          key={inputKey}
          className="sr-only"
          aria-label={t(($) => $.terminal.inputLabel)}
          ref={entry}
          autoComplete="off"
          spellCheck={false}
          onInput={() => {
            onEntrySent.current = entrySession ? () => input(entrySession) : undefined;
          }}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onPaste={(event) => {
            event.preventDefault();
            window.alert(t(($) => $.terminal.entryInterrupted));
          }}
          onBlur={() => {
            setPendingFocus(undefined);
            setComposing(false);
          }}
        />
      )}
      {visibleIds.length === 0 && sessionNotice}
      <div
        className={visible ? "flex min-h-0 flex-1 flex-col" : "hidden"}
        onKeyDownCapture={(event) => {
          if (
            event.key !== "F6" ||
            !event.ctrlKey ||
            !event.shiftKey ||
            event.altKey ||
            event.metaKey ||
            !(event.target instanceof HTMLTextAreaElement) ||
            !event.target.classList.contains("xterm-helper-textarea")
          ) {
            return;
          }

          event.preventDefault();
          event.stopPropagation();

          event.currentTarget
            .querySelector<HTMLButtonElement>(
              '.terminal-toolbar:not([hidden]) button:not([disabled]), [role="search"]:not([hidden]) button:not([disabled])',
            )!
            .focus();
        }}
      >
        <div className="flex shrink-0 items-start">
          <div ref={setMainSearchHost} className="relative min-w-0 flex-1">
            <div
              hidden={searchOpen}
              className="terminal-toolbar hide-on-keyboard flex min-h-[var(--workbench-row-height)] shrink-0 items-center gap-1 border-b border-border bg-muted px-2 max-desk:gap-0 max-desk:px-1"
            >
              {picker(mobile ? "current" : "icon", "closing")}
              {!mobile && !targetPending && (
                <GroupTabs
                  layout={layout}
                  name={name}
                  reported={reported}
                  canDrag={(id) => !mobile && (!!find(id) || opened.has(id))}
                  drag={drag}
                  onSelect={(id) => choose(id)}
                  objectMenu={objectMenu}
                />
              )}
              <span className="flex min-w-0 flex-1 overflow-hidden px-1">
                <ApplicationTitle
                  title={!targetPending && selected ? capabilities[selected]?.title : undefined}
                />
              </span>
              {newButtons()}
              <FocusCycleButton
                active={focusMode.active}
                fullscreen={focusMode.fullscreen}
                next={focusMode.next}
                enterFocusLabel={t(($) => $.terminal.enterFocus)}
                onPointerDown={(event) => event.preventDefault()}
                onClick={focusMode.toggle}
              />
              <TerminalMenu
                id={targetPending ? undefined : selected}
                targetName={!targetPending && selected ? name(selected) : undefined}
                targetTitle={!targetPending && selected ? capabilities[selected]?.title : undefined}
                group={targetPending ? undefined : group}
                hasDisplay={
                  !targetPending &&
                  !!selected &&
                  opened.has(selected) &&
                  !!capabilities[selected]?.hasTerminal
                }
                canRedraw={!!find(selected)}
                mutationDisabled={!enabled}
                mobile={mobile}
                onCommand={command}
                onSplit={(direction) => createSplit(selected, direction)}
                onMaximize={() => {
                  if (!group || !selected) {
                    return;
                  }

                  const next = selectSession(layout, selected);

                  currentGroup(next)!.maximized = !group.maximized;
                  applyUserLayout(next);
                }}
                onDirection={(direction) => {
                  if (group) {
                    revealRequest.current = group.active;
                    setLayout((old) => arrangeGroup(old, group.id, direction));
                  }
                }}
                onSearch={() => {
                  if (selected && !targetPending) {
                    choose(selected, { focus: false });
                    displays.current.get(selected)?.search();
                  }
                }}
                onSettings={() => setSettings(true)}
              />
            </div>
          </div>
        </div>
        {visible && visibleIds.length === 0 && deviceNotice}
        {targetPending && routeSession && (
          <PendingTerminal
            key={routeSession}
            target={{ deviceId: device.id, workspaceId: workspace.id, sessionId: routeSession }}
            endedSession={ended.get(routeSession)}
            checkResult={targetMissing && visible && device.status === "online"}
            checkingList={targetKnown || remote.refreshing}
            canRefresh={device.status === "online" && !remote.refreshing}
            onRetry={() => {
              if (targetMissing) {
                setOpened((previous) => new Set([...previous, routeSession]));
              } else {
                void remote.refresh();
              }
            }}
          />
        )}
        {(groups.length > 0 || opened.size > 0) && (
          <SplitPanes
            paneNotice={
              <>
                {sessionNotice}
                {deviceNotice}
              </>
            }
            retained={memory.terminalScreens}
            deviceId={device.id}
            deviceName={device.name}
            workspaceId={workspace.id}
            workspacePath={workspace.path}
            name={name}
            availability={availability}
            groups={groups}
            current={targetPending ? undefined : group?.id}
            opened={opened}
            revealRequest={revealRequest}
            searchHost={mainSearchHost}
            mobile={mobile}
            mobileSession={mobileSession}
            visible={visible && !targetPending}
            onSizes={(groupId, splitId, sizes) =>
              setLayout((old) => resizeSplit(old, groupId, splitId, sizes))
            }
            events={{
              actions: register,
              capabilities: reportCapabilities,
              requestFocus: (id) => {
                if (!mobile) {
                  setPendingFocus({ id, epoch: selectionEpoch.current, menuClosed: true });
                }
              },
              selectPane,
              input,
              close,
            }}
          />
        )}
        {!(mobile ? selected : members.length) && !targetPending && (
          <div className="flex min-h-0 flex-1 items-center justify-center">
            {/* Selection unmounts this picker, so no close completion callback can run. */}
            {sessions.length > 0 || opened.size > 0 ? picker("label", "closed") : newButtons(true)}
          </div>
        )}
      </div>
      {action && (
        <SessionDialog
          key={`${action.kind}:${action.session.id}`}
          action={action}
          identity={name(action.session.id)}
          mutationDisabled={!enabled}
          busy={remote.busy}
          error={remote.operationError}
          workspace={workspace}
          onClose={() => setAction(undefined)}
          onChange={remote.change}
        />
      )}
      {settings && <TerminalSettings device={device} onClose={() => setSettings(false)} />}
    </div>
  );
}

function PendingTerminal({
  target,
  endedSession,
  checkResult,
  checkingList,
  canRefresh,
  onRetry,
}: {
  target: TerminalTarget;
  endedSession?: EndedSession;
  checkResult: boolean;
  checkingList: boolean;
  canRefresh: boolean;
  onRetry(): void;
}): ReactElement {
  const { t } = useTranslation();

  const { text, storageError } = useComposeDraft(
    target.deviceId,
    target.workspaceId,
    target.sessionId,
  );

  const [result, setResult] = useState<EndResultCheck>({ reason: "checking" });

  const ended = result.reason === "ended";

  const { busy } = useRead({
    enabled: checkResult && !ended,
    initialConnection: "keep-completed",
    dependencies: [target.deviceId, target.workspaceId, target.sessionId, endedSession?.endedAt],
    read: ({ signal }) => readEndResult(target, signal),
    receive: setResult,
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col items-start gap-3 overflow-auto p-4 text-sm">
      <div role="status">
        {checkResult || ended ? (
          <EndResultStatus result={result} />
        ) : (
          <p>
            {checkingList
              ? t(($) => $.terminal.checkingTarget)
              : t(($) => $.terminal.targetUnknown)}
          </p>
        )}
      </div>
      <p className="break-all font-mono text-xs">{endedSession?.name ?? target.sessionId}</p>
      {text && (
        <div className="w-full shrink-0 rounded-md border">
          <div className="flex items-center justify-between px-2">
            {t(($) => $.terminal.composeDraft)}
            <CopyDraft text={text} />
          </div>
          <textarea
            readOnly
            aria-label={t(($) => $.terminal.composeLabel, {
              name: endedSession?.name ?? target.sessionId,
            })}
            className="w-full bg-transparent px-2 py-1 font-mono max-desk:text-base"
            rows={3}
            spellCheck={false}
            value={text}
          />
          {storageError && <DraftSaveWarning />}
        </div>
      )}
      <FinalScreen result={result} className="w-full bg-muted" />
      {!ended && (
        <Button variant="outline" disabled={!canRefresh || busy} onClick={onRetry}>
          {t(($) => $.common.retry)}
        </Button>
      )}
    </div>
  );
}
