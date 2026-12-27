import { signOutBrowser } from "./sign-out";
import { useDeviceDisplayStates } from "./devices/use-device-connection-status";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type ReactElement,
} from "react";
import { useTranslation } from "react-i18next";
import { EdgePanel } from "./components/edge-panel";
import { trackViewport } from "./lib/viewport";
import { useMobile } from "./lib/use-mobile";
import { AppearanceOptions } from "./components/appearance-menu";
import { LanguageOptions } from "./components/language-menu";
import {
  LogOut,
  WifiOff,
  Terminal,
  X,
  Upload,
  CircleAlert,
  PanelLeftClose,
  PanelLeftOpen,
  Files as FilesIcon,
  CalendarClock,
  ArrowLeft,
  ChevronRight,
  LayoutDashboard,
  Settings,
} from "lucide-react";
import {
  terminalReminderIds,
  type BrowserEvent,
  type Device,
  type Workspace as WorkspaceInfo,
} from "@kiteline/shared/protocol";
import type { LoginSession } from "./auth";
import { apiError, errorMessage, post } from "./lib/api";
import { emit } from "./lib/events";
import { ErrorDetails } from "./components/error-notice";
import {
  currentPath,
  currentRoute,
  devicePath,
  navigate,
  parseRoute,
  useRoute,
  workspacePath,
  tasksPath,
  workspaceDestination,
  type WorkspaceTarget,
} from "./lib/navigation";
import { useBrowserControlConnection } from "./devices/use-browser-control-connection";
import { Button } from "./components/ui/button";
import { Dialog } from "./components/ui/dialog";
import { Menu, MenuCheckboxItem, MenuContent, MenuItem, MenuTrigger } from "./components/ui/menu";
import { IconButton } from "./components/icon-button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./components/ui/tooltip";
import { BindingDialog } from "./devices/binding-dialog";
import { DirectoryDialog } from "./devices/directory-dialog";
import {
  DeviceActionDialog,
  type DeviceAction,
  type DeviceActions,
} from "./devices/device-actions";

import { DeviceNavigation } from "./devices/device-navigation";
import { Devices, DeviceDetail } from "./devices/device-views";
import { useLastWorkspace } from "./devices/last-workspace";
import { Workspace } from "./workspace/workspace";
import { WorkspaceMemories, workspaceKey } from "./workspace/memory";
import { reportKey, type ReportTarget } from "./terminal/reports";
import { selectedReportIds, type useTerminalView } from "./terminal/use-terminal-view";
import { reminderCount, workspaceStatuses, type TerminalStatus } from "./devices/workspace-status";
import { TerminalRoster, type RosterNavigation } from "./devices/workspace-badge";
import type { TerminalTarget } from "./terminal/display";
import { GitActions } from "./git/actions";
import { DraftStore, isDirty } from "./files/drafts";
import { DraftView } from "./files/draft-view";
import { OpenFiles } from "./files/open-files";
import { Uploads, uploadSummary } from "./files/uploads";
import { uploadTargetLabel } from "./files/format";
import { UploadDialog } from "./files/upload-dialog";
import { attachmentResultLabel } from "./files/attachment-status";
import { ComposeProvider } from "./terminal/compose";
import { preventFileNavigation } from "./files/input";
import { TabDrafts } from "./workspace/tab-drafts";
import { FileOperationDialog, type FileAction } from "./files/operation-dialog";
import { PortDialog } from "./devices/port-dialog";
import { WriteResults } from "./components/write-results";
import { ReleaseNotice } from "./components/release-notice";
import { AgentReleaseNotice } from "./devices/agent-release-notice";
import { CliDialog, type CliAttachTarget } from "./cli/cli-dialog";
import { useTerminalFocus } from "./terminal/use-terminal-focus";
import { useNotificationTarget, useSystemNotifications } from "./terminal/system-notifications";
import {
  setBrowserNotificationsEnabled,
  useBrowserNotificationPreference,
} from "./terminal/browser-notification-preference";
import { deferredView, ViewBoundary } from "./components/deferred-view";

const TasksPage = deferredView(async () => ({
  default: (await import("./tasks/tasks")).TasksPage,
}));

export function Workbench({
  session,
  setSession,
  authentication,
  terminalView,
}: {
  session?: LoginSession;
  setSession(session?: LoginSession): void;
  authentication: ReactNode;
  terminalView: ReturnType<typeof useTerminalView>;
}): ReactElement {
  const { t } = useTranslation();
  const route = useRoute();
  const mobile = useMobile();
  const authenticated = !!session;

  // These owners survive reauthentication; successful sign-out clears their contents.
  const [memories] = useState(() => new WorkspaceMemories());
  const [drafts] = useState(() => new DraftStore());
  const [tabDrafts] = useState(() => new TabDrafts());
  const [gitActions] = useState(() => new GitActions(tabDrafts));
  const [error, setError] = useState<WorkbenchError>();

  useEffect(
    function watchDownloadFailuresAndPageExit() {
      const unload = (event: BeforeUnloadEvent) => {
        if (
          drafts.snapshot().some(isDirty) ||
          memories.hasUnfinishedComments() ||
          tabDrafts.hasUnsavedText()
        ) {
          event.preventDefault();
          event.returnValue = "";
        }
      };

      const failed = (event: WindowEventMap["kiteline:event"]) => {
        const message = event.detail;

        if (
          message.type === "channel.failed" &&
          message.purpose === "download" &&
          message.error.code !== "cancelled"
        ) {
          setError((current) => {
            const failures =
              current && "downloadFailures" in current ? current.downloadFailures : [];

            return {
              downloadFailures: [
                ...failures.filter(
                  (failure) =>
                    failure.deviceId !== message.deviceId ||
                    failure.workspaceId !== message.workspaceId ||
                    failure.path !== message.path,
                ),
                message,
              ],
            };
          });
        }
      };

      window.addEventListener("beforeunload", unload);
      window.addEventListener("kiteline:event", failed);

      return () => {
        window.removeEventListener("beforeunload", unload);
        window.removeEventListener("kiteline:event", failed);
      };
    },
    [drafts, memories, tabDrafts],
  );

  useEffect(trackViewport, []);
  useEffect(preventFileNavigation, []);

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState<number>();

  const expireSession = useCallback(() => {
    setSession(undefined);
    drafts.setClosing();
  }, [setSession, drafts]);

  async function signOut(): Promise<void> {
    const discard =
      drafts.snapshot().some(isDirty) || memories.hasUnfinishedComments() || tabDrafts.hasDrafts();

    if (discard && !window.confirm(t(($) => $.shell.discardLogout))) {
      return;
    }

    try {
      await signOutBrowser(() => {
        memories.clear();
        drafts.clear();

        const draftsCleared = tabDrafts.clear();

        gitActions.clear();

        setSession(undefined);
        if (!draftsCleared) {
          window.alert(t(($) => $.shell.clearDraftsFailed));
        }
      });
    } catch (error) {
      setError({ cause: error });
    }
  }

  useEffect(
    function watchSessionExpiration() {
      window.addEventListener("kiteline:unauthenticated", expireSession);

      return () => window.removeEventListener("kiteline:unauthenticated", expireSession);
    },
    [expireSession],
  );

  const displayState = useDeviceDisplayStates();
  const control = useBrowserControlConnection(authenticated);
  const { devices, loaded: devicesLoaded, status: connectionStatus } = control;

  useEffect(() => {
    if (devicesLoaded && connectionStatus === "connected") {
      memories.observeDevices(devices);
    }
  }, [memories, devices, devicesLoaded, connectionStatus]);

  useLastWorkspace(route, devices, devicesLoaded && authenticated);
  const device = devices.find((d) => d.id === route.deviceId);
  const workspace = device?.snapshot?.workspaces.find((w) => w.id === route.workspaceId);
  let unavailable: string | undefined;

  if (route.deviceId && !device) {
    if (devicesLoaded) {
      unavailable = t(($) => $.shell.deviceMissing);
    } else if (connectionStatus === "disconnected") {
      unavailable = t(($) => $.common.disconnected);
    } else {
      unavailable = t(($) => $.shell.connectingDevice);
    }
  } else if (route.workspaceId && device && !workspace) {
    if (device.snapshot) {
      unavailable = t(($) => $.shell.workspaceMissing);
    } else if (displayState(device).status === "online") {
      unavailable = t(($) => $.common.loading);
    } else {
      unavailable = t(($) => $.common[displayState(device).text]);
    }
  }

  let contextTitle: string = t(($) => $.common.devices);

  if (!route.valid) {
    contextTitle = t(($) => $.shell.pageMissing);
  } else if (route.tasks) {
    contextTitle = `${t(($) => $.schedules.title)}${device ? ` · ${device.name}` : ""}`;
  } else if (route.deviceId) {
    if (unavailable) {
      contextTitle = unavailable;
    } else if (device) {
      contextTitle = device.name;
    }
  }

  let title: string;

  if (session && route.valid && device && workspace && route.tool) {
    title = `${workspace.name} · ${t(($) => $.common[route.tool!])} · ${device.name} · Kiteline`;
  } else {
    title = session ? `${contextTitle} · Kiteline` : "Kiteline";
  }

  const terminalFocus = useTerminalFocus(
    session &&
      route.valid &&
      (!mobile || route.tool === "terminal" || (route.tool === "files" && route.query.draft)) &&
      device &&
      workspace
      ? `${workspaceKey({ deviceId: device.id, workspaceId: workspace.id })}:${route.tool}`
      : undefined,
    session && route.valid && device && workspace
      ? workspaceKey({ deviceId: device.id, workspaceId: workspace.id })
      : undefined,
  );

  useLayoutEffect(() => {
    if (authenticated) {
      drafts.observeDevices(devices);
    }
  }, [drafts, devices, authenticated]);

  return session ? (
    <SignedInWorkbench
      route={route}
      mobile={mobile}
      control={control}
      device={device}
      workspace={workspace}
      unavailable={unavailable}
      contextTitle={contextTitle}
      title={title}
      drafts={drafts}
      tabDrafts={tabDrafts}
      gitActions={gitActions}
      memories={memories}
      sidebarOpen={sidebarOpen}
      setSidebarOpen={setSidebarOpen}
      sidebarWidth={sidebarWidth}
      setSidebarWidth={setSidebarWidth}
      error={error}
      setError={setError}
      terminalFocus={terminalFocus}
      terminalView={terminalView}
      onSignOut={signOut}
    />
  ) : (
    <>
      <PageTitle title={title} />
      {authentication}
    </>
  );
}

const terminalVisitsKey = "kiteline.terminalVisits";

function readTerminalVisits(): string[] {
  try {
    const keys: unknown = JSON.parse(sessionStorage.getItem(terminalVisitsKey) ?? "null");

    if (Array.isArray(keys) && keys.every((key) => typeof key === "string")) {
      return keys;
    }
  } catch {
    // Per-tab navigation order is optional when browser storage is disabled.
  }

  return [];
}

function PageTitle({ title, reminderCount = 0 }: { title: string; reminderCount?: number }): null {
  useEffect(() => {
    document.title = `${reminderCount ? `(${reminderCount}) ` : ""}${title}`;
  }, [title, reminderCount]);

  return null;
}

type WorkbenchError =
  | { cause: unknown }
  | { downloadFailures: Extract<BrowserEvent, { type: "channel.failed" }>[] };

interface SignedInWorkbenchProps {
  route: ReturnType<typeof useRoute>;
  mobile: boolean;
  control: ReturnType<typeof useBrowserControlConnection>;
  device?: Device;
  workspace?: WorkspaceInfo;
  unavailable?: string;
  contextTitle: string;
  title: string;
  drafts: DraftStore;
  tabDrafts: TabDrafts;
  gitActions: GitActions;
  memories: WorkspaceMemories;
  sidebarOpen: boolean;
  setSidebarOpen(open: boolean): void;
  sidebarWidth?: number;
  setSidebarWidth(width: number): void;
  error?: WorkbenchError;
  setError(error?: WorkbenchError): void;
  terminalFocus: ReturnType<typeof useTerminalFocus>;
  terminalView: ReturnType<typeof useTerminalView>;
  onSignOut(): Promise<void>;
}

function SignedInWorkbench({
  route,
  mobile,
  control,
  device,
  workspace,
  unavailable,
  contextTitle,
  title,
  drafts,
  tabDrafts,
  gitActions,
  memories,
  sidebarOpen,
  setSidebarOpen,
  sidebarWidth,
  setSidebarWidth,
  error,
  setError,
  terminalFocus,
  terminalView,
  onSignOut,
}: SignedInWorkbenchProps): ReactElement {
  const { t } = useTranslation();
  const { devices, loaded: devicesLoaded, status: connectionStatus } = control;
  const [workspaceControls, setWorkspaceControls] = useState<HTMLDivElement | null>(null);
  const [workspaceTools, setWorkspaceTools] = useState<HTMLDivElement | null>(null);
  const navigationToggle = useRef<HTMLButtonElement>(null);
  const mainContent = useRef<HTMLElement>(null);
  const focusContentAfterClose = useRef(false);

  const [binding, setBinding] = useState(false);
  const bindingReturnFocus = useRef<boolean | HTMLElement | null>(true);
  const [cliDialog, setCliDialog] = useState<{ target?: CliAttachTarget }>();
  const [openFiles, setOpenFiles] = useState(false);
  const [mobileNavigation, setMobileNavigation] = useState(false);
  const [directoryDevice, setDirectoryDevice] = useState<{ device: Device; origin: string }>();
  const [action, setAction] = useState<DeviceAction>();
  const [portDevice, setPortDevice] = useState<string>();
  const [notificationsChanging, setNotificationsChanging] = useState(false);

  const [uploads] = useState(
    () =>
      new Uploads((batch, result) => {
        emit("kiteline:file-written", {
          deviceId: batch.deviceId,
          workspaceId: batch.workspaceId,
          path: result.path,
        });
      }),
  );

  const uploadState = useSyncExternalStore(uploads.subscribe, uploads.snapshot);

  useEffect(() => () => uploads.dispose(), [uploads]);
  const uploadsBusy = uploadState.batches.some((batch) => batch.busy);

  useEffect(() => {
    if (!uploadsBusy) {
      return;
    }

    const unload = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = "";
    };

    window.addEventListener("beforeunload", unload);

    return () => window.removeEventListener("beforeunload", unload);
  }, [uploadsBusy]);

  const [fileOperation, setFileOperation] = useState<{
    deviceId: string;
    workspaceId: string;
    deviceName: string;
    workspaceName: string;
    folder: string;
    action: FileAction;
  }>();

  const [expanded, setExpanded] = useState(new Map<string, string>());
  const clearing = useRef(new Set<string>());

  const notificationPreference = useBrowserNotificationPreference();

  useSystemNotifications(notificationPreference.enabled, devices, (cause) => setError({ cause }));

  async function toggleNotifications(enabled: boolean) {
    setNotificationsChanging(true);
    try {
      await setBrowserNotificationsEnabled(enabled);
    } catch (cause) {
      setError({ cause });
    } finally {
      setNotificationsChanging(false);
    }
  }

  function expandReport(report: ReportTarget): void {
    setExpanded((current) => {
      const next = new Map<string, string>();

      for (const terminal of terminals) {
        if (terminal.pendingNotice) {
          const key = reportKey(terminal);
          const { reportId } = terminal.pendingNotice;

          if (current.get(key) === reportId) {
            next.set(key, reportId);
          }
        }
      }

      next.set(reportKey(report), report.noticeId);

      return next;
    });
  }

  function handleReport(report: ReportTarget): void {
    const { deviceId, workspaceId, sessionId, noticeId } = report;

    if (clearing.current.has(noticeId)) {
      return;
    }

    clearing.current.add(noticeId);

    void post(`/api/devices/${encodeURIComponent(deviceId)}/notices/activate`, {
      workspaceId,
      sessionId,
      noticeId,
    })
      .catch((cause: unknown) => setError({ cause }))
      .finally(() => clearing.current.delete(noticeId));
  }

  // Pending compose replies use the report and the expanded IDs from the time of submission.
  function handleAfterInput(report: ReportTarget): void {
    if (expanded.get(reportKey(report)) === report.noticeId) {
      handleReport(report);
    }
  }

  const deviceSessions = control.sessions;
  const statuses = workspaceStatuses(devices, deviceSessions);
  const terminals = [...statuses.values()].flatMap((status) => status.terminals);
  const count = reminderCount(terminals);
  const [visits, setVisits] = useState<string[]>(readTerminalVisits);
  const reporting = useRef(new Map<string, "seen" | "visited">());

  const viewing =
    route.deviceId && route.workspaceId && route.query.session && route.tool === "terminal"
      ? reportKey({
          deviceId: route.deviceId,
          workspaceId: route.workspaceId,
          sessionId: route.query.session,
        })
      : undefined;

  function recordView(
    target: TerminalTarget,
    reportIds: string[],
    viewed: "seen" | "visited",
  ): void {
    if (viewed === "visited") {
      const key = reportKey(target);

      if (visits.at(-1) !== key) {
        const known = new Set(terminals.map(reportKey));
        const next = visits.filter((item) => item !== key && known.has(item));

        next.push(key);
        setVisits(next);
        try {
          sessionStorage.setItem(terminalVisitsKey, JSON.stringify(next));
        } catch {
          // The current page still remembers which terminal it visited last.
        }
      }
    }

    if (!reportIds.length) {
      return;
    }

    const { deviceId, workspaceId, sessionId } = target;
    const viewKey = JSON.stringify(reportIds);
    const pending = reporting.current.get(viewKey);

    // Selection, focus and input can arrive together before the server publishes this visit.
    if (pending === viewed || pending === "visited") {
      return;
    }

    reporting.current.set(viewKey, viewed);

    void post(`/api/devices/${encodeURIComponent(deviceId)}/sessions/view`, {
      workspaceId,
      sessionId,
      reportIds,
      viewed,
    })
      .catch((cause: unknown) => setError({ cause }))
      .finally(() => {
        if (reporting.current.get(viewKey) === viewed) {
          reporting.current.delete(viewKey);
        }
      });
  }

  const rosterNavigation: RosterNavigation = {
    viewing,
    visits,
    reports: { expand: expandReport, handle: handleReport },
    open(terminal: TerminalStatus): void {
      if (device && workspace) {
        const workspaceLayout = memories.get({
          deviceId: device.id,
          workspaceId: workspace.id,
        })?.presentation;

        history.replaceState({ ...history.state, workspaceLayout }, "");
      }

      choose(workspaceDestination(terminal, "terminal", { session: terminal.sessionId }), {
        focusInput: true,
        reportIds: terminalReminderIds(terminal),
      });
    },
  };

  useNotificationTarget(() => showContent({ keyboard: false }));

  const routePath = currentPath();

  useEffect(
    function closeMobileNavigationAfterRouteChange() {
      setMobileNavigation(false);
    },
    [routePath],
  );

  useEffect(
    function closePortWhenDeviceChanges() {
      setPortDevice(undefined);
    },
    [route.deviceId],
  );

  const portTarget = devices.find((d) => d.id === portDevice);
  const directoryTarget = devices.find((item) => item.id === directoryDevice?.device.id);

  const directoryEnvironment =
    directoryTarget?.status === "online" ? directoryTarget.environment : undefined;

  const navigationVisible = !terminalFocus.active && (mobile ? mobileNavigation : sidebarOpen);

  const orphan =
    route.tool === "files" && route.deviceId && route.workspaceId && (!device || !workspace)
      ? drafts.find(
          {
            deviceId: route.deviceId,
            workspaceId: route.workspaceId,
            path: route.query.file ?? "",
          },
          route.query.draft,
        )
      : undefined;

  function choose(
    path: string,
    {
      restoreWorkspace = true,
      keyboard = false,
      focusInput = false,
      reportIds,
    }: {
      restoreWorkspace?: boolean;
      keyboard?: boolean;
      focusInput?: boolean;
      reportIds?: string[];
    } = {},
  ): void {
    const destination = parseRoute(new URL(path, window.location.origin));

    const saved =
      restoreWorkspace &&
      destination.deviceId &&
      destination.workspaceId &&
      Object.values(destination.query).every((value) => value === undefined)
        ? memories.get({ deviceId: destination.deviceId, workspaceId: destination.workspaceId })
            ?.presentation?.path
        : undefined;

    const target = saved ?? path;

    navigate(target);
    const next = currentRoute();

    if (next.tool === "terminal") {
      const selection = {
        deviceId: next.deviceId!,
        workspaceId: next.workspaceId!,
        sessionId: next.query.session,
      };

      terminalView.requestView({
        ...selection,
        focusInput,
        reportIds:
          reportIds ??
          selectedReportIds(
            selection,
            deviceSessions[selection.deviceId],
            memories.get(selection)?.terminalLayout,
          ),
      });
    }

    showContent({ keyboard });
  }

  function openWorkspace(target: WorkspaceTarget, origin: string): void {
    if (currentPath() === origin) {
      choose(workspacePath(target.deviceId, target.workspaceId));
    }
  }

  function showContent({ keyboard }: { keyboard: boolean }) {
    if (keyboard && mobile && mobileNavigation) {
      focusContentAfterClose.current = true;
    }

    setMobileNavigation(false);
    setError(undefined);
    if (keyboard && !(mobile && mobileNavigation)) {
      mainContent.current?.focus({ preventScroll: true });
    }
  }

  function openBinding() {
    bindingReturnFocus.current = mobile && mobileNavigation ? navigationToggle.current : true;
    setMobileNavigation(false);
    setBinding(true);
  }

  const deviceActions: DeviceActions = {
    navigate: choose,
    addWorkspace: (device) => setDirectoryDevice({ device, origin: currentPath() }),
    openAction: setAction,
    openPort: setPortDevice,
  };

  const navigationProps = {
    statuses,
    rosterNavigation,
    devices,
    drafts,
    actions: deviceActions,
    deviceId: device?.id,
    workspaceId: workspace?.id,
    tool: route.tool,
    onBind: openBinding,
  };

  const navigationLabel = navigationVisible
    ? t(($) => $.shell.collapseSidebar)
    : t(($) => $.shell.expandSidebar);

  const navigationButton = (
    <IconButton
      ref={navigationToggle}
      label={navigationLabel}
      aria-expanded={navigationVisible}
      aria-controls="device-sidebar"
      className="relative"
      onClick={() => {
        if (terminalFocus.active) {
          terminalFocus.exit();
        }

        if (mobile) {
          setMobileNavigation(true);
        } else {
          setSidebarOpen(!navigationVisible);
        }
      }}
    >
      {navigationVisible ? <PanelLeftClose /> : <PanelLeftOpen />}
    </IconButton>
  );

  function renderMain(): ReactElement {
    if (!route.valid) {
      return (
        <div className="p-6">
          {t(($) => $.shell.pageMissing)}
          <Button variant="ghost" onClick={() => choose("/devices")}>
            {t(($) => $.shell.backDevices)}
          </Button>
        </div>
      );
    }

    if (route.tasks) {
      return <TasksPage devices={devices} devicesLoaded={devicesLoaded} route={route.tasks} />;
    }

    if (!route.deviceId) {
      return (
        <Devices
          devices={devices}
          loaded={devicesLoaded}
          onNavigate={choose}
          onBind={openBinding}
        />
      );
    }

    if (orphan) {
      return (
        <ViewBoundary key={orphan.id} active>
          <DraftView
            store={drafts}
            draft={orphan}
            unavailable={
              !device
                ? t(($) => $.shell.missingDeviceDraft)
                : t(($) => $.shell.missingWorkspaceDraft)
            }
          />
        </ViewBoundary>
      );
    }

    if (!device) {
      return (
        <div className="space-y-3 p-6">
          <p className="text-muted-foreground">{unavailable}</p>
          <Button variant="outline" onClick={() => choose("/devices")}>
            {t(($) => $.shell.backDevices)}
          </Button>
        </div>
      );
    }

    if (route.workspaceId) {
      if (!workspace) {
        return (
          <div className="space-y-3 p-6">
            <p className="text-muted-foreground">{unavailable}</p>
            <Button variant="outline" onClick={() => choose(devicePath(device.id))}>
              {t(($) => $.shell.backDevice)}
            </Button>
          </div>
        );
      }

      return (
        <ViewBoundary
          key={workspaceKey({ deviceId: device.id, workspaceId: workspace.id })}
          active
          actions={
            <Button variant="outline" onClick={() => choose("/devices")}>
              <ArrowLeft />
              {t(($) => $.shell.backDevices)}
            </Button>
          }
        >
          <Workspace
            device={device}
            workspace={workspace}
            memory={memories.forTarget({ deviceId: device.id, workspaceId: workspace.id })}
            onLayout={memories.saveTerminalLayout}
            onOpenWorkspace={openWorkspace}
            onReportInput={handleAfterInput}
            onTerminalView={recordView}
            terminalView={terminalView}
            focusMode={terminalFocus}
            programStatuses={statuses}
            deviceSessions={deviceSessions[device.id]}
            onCliAttach={(target) => setCliDialog({ target })}
            store={drafts}
            actions={gitActions}
            controlsHost={workspaceControls}
            toolsHost={workspaceTools}
            navigationOpen={mobile && mobileNavigation}
            uploadDialogOpen={uploadState.activeId !== undefined}
            onOperation={(action, folder) =>
              setFileOperation({
                deviceId: device.id,
                workspaceId: workspace.id,
                deviceName: device.name,
                workspaceName: workspace.name,
                folder,
                action,
              })
            }
            onUpload={(files, folder) => {
              const id = uploads.add(
                {
                  deviceId: device.id,
                  workspaceId: workspace.id,
                  files,
                  label: uploadTargetLabel({
                    deviceName: device.name,
                    targetName: workspace.name,
                    path: folder,
                  }),
                },
                { purpose: "upload", folder },
              );

              uploads.show(id);
            }}
          />
        </ViewBoundary>
      );
    }

    return (
      <DeviceDetail
        key={device.id}
        device={device}
        actions={deviceActions}
        sessions={deviceSessions[device.id]}
      />
    );
  }

  return (
    <ComposeProvider drafts={tabDrafts} uploads={uploads}>
      <PageTitle title={title} reminderCount={count.unseen} />
      <a
        href="#workbench-main"
        onClick={(event) => {
          event.preventDefault();
          mainContent.current?.focus({ preventScroll: true });
        }}
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[60] focus:rounded focus:border focus:border-border focus:bg-background focus:px-4 focus:py-3 focus:text-sm"
      >
        {t(($) => $.shell.skipToContent)}
      </a>
      <div
        data-terminal-focus={terminalFocus.active ? "" : undefined}
        className="workbench-shell fixed top-[var(--app-top,0px)] left-0 flex h-[var(--app-height,100vh)] w-full min-h-0 overflow-clip bg-background"
      >
        <EdgePanel
          desktopWidth={sidebarWidth}
          onDesktopWidthChange={setSidebarWidth}
          id="device-sidebar"
          side="left"
          mobile={mobile}
          open={navigationVisible}
          onClose={() => setMobileNavigation(false)}
          returnFocus={() => {
            if (focusContentAfterClose.current) {
              focusContentAfterClose.current = false;

              return mainContent.current;
            }

            return navigationToggle.current;
          }}
          label={t(($) => $.shell.deviceWorkspaces)}
          className="workbench-sidebar flex min-h-0 shrink-0 flex-col border-r border-border bg-muted"
        >
          <div className="flex min-h-12 shrink-0 items-center gap-2 px-4">
            <span className="flex size-6 items-center justify-center rounded bg-foreground text-sm font-semibold text-background">
              k
            </span>
            <strong className="min-w-0 flex-1 text-sm">Kiteline</strong>
            {mobile && (
              <IconButton
                label={t(($) => $.shell.returnToContent)}
                onClick={() => setMobileNavigation(false)}
              >
                <ArrowLeft />
              </IconButton>
            )}
          </div>
          <div className="shrink-0 space-y-1 px-2 pb-4">
            <Button
              variant="ghost"
              className={
                "sidebar-item w-full justify-start " +
                (route.valid && !route.tasks && !route.deviceId
                  ? "bg-background text-primary hover:bg-background"
                  : "")
              }
              aria-current={route.valid && !route.tasks && !route.deviceId ? "page" : undefined}
              onClick={(event) => choose("/devices", { keyboard: event.detail === 0 })}
            >
              <LayoutDashboard />
              {t(($) => $.common.devices)}
            </Button>
            <Button
              variant="ghost"
              className={
                "sidebar-item w-full justify-start " +
                (route.tasks ? "bg-background text-primary hover:bg-background" : "")
              }
              aria-current={route.tasks ? "page" : undefined}
              onClick={(event) => choose(tasksPath(), { keyboard: event.detail === 0 })}
            >
              <CalendarClock />
              <span className="min-w-0 flex-1 truncate text-left">
                {t(($) => $.schedules.title)}
              </span>
            </Button>
          </div>
          <div className="scroll-area min-h-0 flex-1 overflow-auto">
            <DeviceNavigation {...navigationProps} />
          </div>
          <div className="shrink-0 border-t border-border p-2">
            <Menu>
              <MenuTrigger render={<Button variant="ghost" className="w-full justify-start" />}>
                <Settings />
                <span className="flex-1 text-left">{t(($) => $.shell.settings)}</span>
                {!!uploadState.batches.length && (
                  <span
                    aria-label={t(($) => $.shell.uploadStatus, {
                      count: uploadState.batches.length,
                    })}
                    className={
                      uploadState.batches.some((batch) => {
                        const summary = uploadSummary(batch);

                        return summary.failed + summary.unknown > 0;
                      })
                        ? "text-xs text-destructive"
                        : "text-xs text-primary"
                    }
                  >
                    {uploadState.batches.length}
                  </span>
                )}
              </MenuTrigger>
              <MenuContent>
                {!(workspace && route.tool === "terminal") &&
                  (terminalFocus.canFullscreen || terminalFocus.fullscreen) && (
                    <MenuItem
                      onClick={() => {
                        if (mobile) {
                          setMobileNavigation(false);
                        }

                        void terminalFocus.toggleFullscreen();
                      }}
                    >
                      {t(($) =>
                        terminalFocus.fullscreen
                          ? $.terminal.exitFullscreen
                          : $.terminal.enterFullscreen,
                      )}
                    </MenuItem>
                  )}
                <MenuItem onClick={() => setCliDialog({})}>
                  <Terminal />
                  {t(($) => $.cliSetup.title)}
                </MenuItem>
                <MenuItem
                  onClick={() => {
                    setMobileNavigation(false);
                    setOpenFiles(true);
                  }}
                >
                  <FilesIcon />
                  {t(($) => $.files.openFiles)}
                </MenuItem>
                <div className="my-1 border-t border-border" />
                <MenuCheckboxItem
                  checked={notificationPreference.enabled}
                  disabled={notificationsChanging || !notificationPreference.available}
                  onCheckedChange={(enabled) => void toggleNotifications(enabled)}
                >
                  {t(($) => $.shell.systemNotifications)}
                </MenuCheckboxItem>
                {!notificationPreference.available && (
                  <p className="max-w-64 px-2 py-1.5 text-xs text-muted-foreground">
                    {t(($) => $.shell.notificationsUnavailable)}
                  </p>
                )}
                <div className="my-1 border-t border-border" />
                <LanguageOptions />
                <div className="my-1 border-t border-border" />
                <AppearanceOptions />
                <div className="my-1 border-t border-border" />
                {uploadState.batches.map((item) => {
                  const summary = uploadSummary(item);
                  const failed = summary.failed + summary.unknown > 0;

                  const destination =
                    item.source.purpose === "attachment"
                      ? t(($) => $.files.attachDestination, { target: item.label })
                      : t(($) => $.files.uploadDestination, { target: item.label });

                  let status: string;

                  const attachmentLabel =
                    item.source.purpose === "attachment"
                      ? attachmentResultLabel(t, summary)
                      : undefined;

                  if (attachmentLabel) {
                    status = attachmentLabel;
                  } else if (item.busy) {
                    status = t(($) => $.files.batchInProgress);
                  } else if (summary.failed && summary.unknown) {
                    status = t(($) => $.files.batchMixedResults, {
                      failed: summary.failed,
                      unknown: summary.unknown,
                    });
                  } else if (summary.unknown) {
                    status = t(($) => $.files.resultUnconfirmed);
                  } else if (summary.failed) {
                    status = t(($) => $.files.attachFailed, { count: summary.failed });
                  } else if (item.cancelled) {
                    status = t(($) => $.common.cancelled);
                  } else {
                    status = t(($) => $.files.notUploaded);
                  }

                  return (
                    <MenuItem key={item.id} onClick={() => uploads.show(item.id)}>
                      {failed ? <CircleAlert className="text-destructive" /> : <Upload />}
                      <span
                        className="block min-w-0 max-w-[min(20rem,calc(100vw_-_5rem))] text-xs"
                        title={item.label}
                      >
                        <span className="block truncate">{destination}</span>
                        <span className="block truncate">
                          {t(($) => $.files.batchFiles, {
                            name: item.files[0]?.name ?? "",
                            count: item.files.length,
                          })}
                        </span>
                        <span
                          className={
                            failed ? "block text-destructive" : "block text-muted-foreground"
                          }
                        >
                          {status}
                        </span>
                      </span>
                    </MenuItem>
                  );
                })}
                <MenuItem onClick={() => void onSignOut()}>
                  <LogOut />
                  {t(($) => $.shell.logout)}
                </MenuItem>
              </MenuContent>
            </Menu>
          </div>
        </EdgePanel>
        <main
          id="workbench-main"
          ref={mainContent}
          tabIndex={-1}
          aria-label={t(($) => $.shell.mainContent)}
          className="flex min-w-0 flex-1 flex-col outline-none desk:min-w-[400px]"
        >
          <ReleaseNotice />
          <WriteResults />
          <header
            hidden={terminalFocus.active && mobile}
            data-terminal-focus={terminalFocus.active || undefined}
            className="workbench-title hide-on-keyboard flex min-h-[var(--workbench-row-height)] shrink-0 items-center gap-2 border-b border-border bg-background px-1 max-desk:min-h-11"
          >
            {!terminalFocus.active && navigationButton}
            {workspace && (
              <span className="hidden min-w-0 max-w-40 items-center gap-2 text-xs text-muted-foreground desk:flex">
                <span className="truncate">{device?.name}</span>
                <ChevronRight size={12} className="shrink-0" />
              </span>
            )}
            <strong
              className="min-w-0 flex-1 truncate text-xs font-medium"
              title={workspace ? `${device?.name} · ${workspace.name}` : contextTitle}
            >
              {workspace?.name ?? contextTitle}
            </strong>
            {connectionStatus === "disconnected" && (
              <Tooltip>
                <TooltipTrigger
                  render={<span />}
                  role="img"
                  className="flex size-8 shrink-0 items-center justify-center text-muted-foreground max-desk:size-11"
                  aria-label={t(($) => $.common.eventDisconnected)}
                >
                  <WifiOff size={16} aria-hidden="true" />
                </TooltipTrigger>
                <TooltipContent>{t(($) => $.common.eventDisconnected)}</TooltipContent>
              </Tooltip>
            )}
            <TerminalRoster
              terminals={terminals}
              navigation={rosterNavigation}
              unknownDevices={devices.filter((entry) => !deviceSessions[entry.id]?.loaded)}
            />
            <div ref={setWorkspaceControls} className="flex shrink-0 items-center gap-1" />
          </header>
          <div className="relative flex min-h-0 flex-1 flex-col">
            {route.valid && !route.tasks && device && (!route.workspaceId || workspace) && (
              <AgentReleaseNotice
                key={`agent-release:${device.id}`}
                device={device}
                showOffline={!workspace}
              />
            )}
            {!!error && (
              <div
                role="alert"
                data-list={error && "downloadFailures" in error ? "" : undefined}
                className="workbench-notice flex shrink-0 items-start gap-2 border-b border-border bg-danger-soft px-4 py-2 text-sm text-destructive"
              >
                <div className="min-w-0 flex-1 break-words">
                  {error && "downloadFailures" in error ? (
                    <ul className="scroll-area max-h-36 space-y-1 overflow-auto">
                      {error.downloadFailures.map((failure) => {
                        const device = devices.find((item) => item.id === failure.deviceId);

                        const workspace = device?.snapshot?.workspaces.find(
                          (item) => item.id === failure.workspaceId,
                        );

                        const cause = apiError(failure.error);

                        return (
                          <li
                            key={JSON.stringify([
                              failure.deviceId,
                              failure.workspaceId,
                              failure.path,
                            ])}
                          >
                            {t(($) => $.shell.downloadFailed, {
                              path: `${device?.name ?? failure.deviceId} / ${workspace?.name ?? failure.workspaceId} / ${failure.path}`,
                              error: errorMessage(cause, { diagnostic: false }),
                            })}
                            <ErrorDetails error={cause} />
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <>
                      {errorMessage(error.cause, { diagnostic: false })}
                      <ErrorDetails error={error.cause} />
                    </>
                  )}
                </div>
                {!!error && (
                  <IconButton
                    label={t(($) => $.common.dismiss)}
                    onClick={() => setError(undefined)}
                  >
                    <X />
                  </IconButton>
                )}
              </div>
            )}
            {terminalFocus.error && (
              <div
                role="alert"
                className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2 text-sm text-destructive"
              >
                <span className="flex-1">{t(($) => $.terminal[terminalFocus.error!])}</span>
                <IconButton label={t(($) => $.common.dismiss)} onClick={terminalFocus.dismiss}>
                  <X />
                </IconButton>
              </div>
            )}
            {renderMain()}
          </div>
        </main>
        <div ref={setWorkspaceTools} className="contents" />
      </div>
      <OpenFiles store={drafts} open={openFiles} onOpenChange={setOpenFiles} />
      {cliDialog && (
        <CliDialog
          devices={devices}
          deviceSessions={cliDialog.target && deviceSessions[cliDialog.target.deviceId]}
          target={cliDialog.target}
          onClose={() => setCliDialog(undefined)}
        />
      )}
      {portTarget && (
        <PortDialog
          key={portTarget.id}
          device={portTarget}
          onClose={() => setPortDevice(undefined)}
        />
      )}
      <Dialog open={binding} onOpenChange={setBinding}>
        {binding && (
          <BindingDialog
            devices={devices}
            finalFocus={() => bindingReturnFocus.current}
            onDevice={(id) => {
              setBinding(false);
              choose(devicePath(id));
            }}
            onAddWorkspace={(device) => {
              bindingReturnFocus.current = false;
              setBinding(false);
              deviceActions.addWorkspace(device);
            }}
          />
        )}
      </Dialog>
      {uploadState.batches.map((batch) => (
        <UploadDialog
          key={batch.id}
          batch={batch}
          uploads={uploads}
          open={uploadState.activeId === batch.id}
        />
      ))}
      {fileOperation && (
        <FileOperationDialog
          {...fileOperation}
          store={drafts}
          onClose={() => setFileOperation(undefined)}
          onResult={(items) => {
            const { deviceId, workspaceId, action } = fileOperation;

            emit("kiteline:files-operated", { deviceId, workspaceId, kind: action.kind, items });
          }}
        />
      )}
      {directoryDevice && (
        <DirectoryDialog
          key={directoryDevice.device.id}
          deviceId={directoryDevice.device.id}
          environment={directoryEnvironment}
          lastSeenAt={directoryTarget?.lastSeenAt}
          onClose={() => setDirectoryDevice(undefined)}
          onAdded={(w) => {
            const id = directoryDevice.device.id;

            setDirectoryDevice(undefined);
            openWorkspace({ deviceId: id, workspaceId: w.id }, directoryDevice.origin);
          }}
        />
      )}
      {action && (
        <DeviceActionDialog
          action={action}
          onClose={() => setAction(undefined)}
          onNavigate={(path) => choose(path, { restoreWorkspace: false })}
        />
      )}
    </ComposeProvider>
  );
}
