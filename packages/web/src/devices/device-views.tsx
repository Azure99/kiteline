import { useTranslation } from "react-i18next";
import {
  ChevronRight,
  Folder,
  FolderPlus,
  Monitor,
  Server,
  FileText,
  GitBranch,
  Terminal,
  CalendarClock,
} from "lucide-react";
import type { Device } from "@kiteline/shared/protocol";
import { SessionListErrorSlot, type SessionListErrorPresentation } from "./session-list-error";
import { Button } from "../components/ui/button";
import { devicePath, workspacePath, tasksPath } from "../lib/navigation";
import type { DeviceActions } from "./device-actions";
import { useEffect, type ReactNode, type ReactElement } from "react";
import type { DeviceSessions } from "./workspace-status";
import type { RecentWorkspace } from "./recent-workspaces";
import { DeviceMenu } from "./device-menu";
import { WorkspaceMenu } from "./workspace-menu";
import { useBrowserConnection, useDeviceDisplayStates } from "./use-device-connection-status";

const toolIcons = { terminal: Terminal, files: FileText, git: GitBranch };

export function Home({
  devices,
  loaded,
  recents,
  onNavigate,
  onBind,
}: {
  devices: Device[];
  loaded: boolean;
  recents: RecentWorkspace[];
  onNavigate: (path: string) => void;
  onBind: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const displayState = useDeviceDisplayStates();
  const { status } = useBrowserConnection();

  const recentTargets = recents.flatMap((entry) => {
    const device = devices.find((item) => item.id === entry.deviceId);
    const workspace = device?.snapshot?.workspaces.find((item) => item.id === entry.workspaceId);

    return device && workspace ? [{ entry, device, workspace }] : [];
  });

  function renderDeviceList(): ReactElement {
    if (!loaded) {
      return (
        <p className="py-8 text-center text-muted-foreground">
          {status === "disconnected" ? t(($) => $.common.disconnected) : t(($) => $.common.loading)}
        </p>
      );
    }

    if (devices.length === 0) {
      return (
        <div className="py-16 text-center text-muted-foreground">
          <Monitor size={30} className="mx-auto mb-3" />
          <p>{t(($) => $.devices.noDevices)}</p>
          <Button className="mt-4" onClick={onBind}>
            {t(($) => $.devices.bind)}
          </Button>
        </div>
      );
    }

    return (
      <div className="divide-y divide-border border-y border-border">
        {devices.map((device) => (
          <button
            key={device.id}
            className="flex w-full flex-wrap items-center gap-3 py-4 text-left hover:bg-muted"
            onClick={() => onNavigate(devicePath(device.id))}
          >
            <Server size={20} className="shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 basis-32 truncate font-medium">{device.name}</span>
            <span className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="status-dot" data-status={displayState(device).status} />
              {t(($) => $.common[displayState(device).text])}
            </span>
            <span className="text-xs text-muted-foreground">
              {t(($) => $.devices.workspaces, { count: device.snapshot?.workspaces.length ?? 0 })}
            </span>
            <ChevronRight size={15} />
          </button>
        ))}
      </div>
    );
  }

  return (
    <section className="scroll-area overflow-auto p-5">
      {recentTargets.length > 0 && (
        <section className="mb-7" aria-label={t(($) => $.home.recentWorkspaces)}>
          <h2 className="mb-3 text-sm font-semibold">{t(($) => $.home.recentWorkspaces)}</h2>
          <div className="divide-y divide-border border-y border-border">
            {recentTargets.map(({ entry, device, workspace }) => {
              const ToolIcon = toolIcons[entry.lastTool];

              return (
                <button
                  key={`${device.id}:${workspace.id}`}
                  className="flex min-h-14 w-full items-center gap-3 py-2 text-left hover:bg-muted"
                  onClick={() => onNavigate(workspacePath(device.id, workspace.id, entry.lastTool))}
                >
                  <Folder size={18} className="shrink-0 text-primary" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium" title={workspace.name}>
                      {workspace.name}
                    </span>
                    <span
                      className="block truncate text-xs text-muted-foreground"
                      title={`${device.name} · ${workspace.path}`}
                    >
                      {device.name} · {workspace.path}
                    </span>
                  </span>
                  <span
                    className="status-dot shrink-0"
                    data-status={displayState(device).status}
                    aria-label={t(($) => $.common[displayState(device).text])}
                  />
                  <ToolIcon
                    size={16}
                    className="shrink-0 text-muted-foreground"
                    aria-label={t(($) => $.common[entry.lastTool])}
                  />
                  <ChevronRight size={15} className="shrink-0" />
                </button>
              );
            })}
          </div>
        </section>
      )}
      <h2 className="mb-3 text-sm font-semibold">{t(($) => $.common.devices)}</h2>
      {renderDeviceList()}
    </section>
  );
}

export function DeviceDetail({
  device,
  actions,
  sessions,
  sessionListErrors,
  covered = false,
}: {
  device: Device;
  actions: DeviceActions;
  sessions?: DeviceSessions;
  sessionListErrors: SessionListErrorPresentation;
  covered?: boolean;
}): ReactNode {
  const { t, i18n } = useTranslation();
  const displayState = useDeviceDisplayStates();

  const observation = sessions?.loaded ? sessions.sessions : undefined;
  const counts: Record<string, number> = {};

  for (const session of observation ?? []) {
    counts[session.workspaceId] = (counts[session.workspaceId] ?? 0) + 1;
  }

  const observationStale = !displayState(device).operable || !sessions?.valid;
  const source = sessions?.read;

  useEffect(() => source?.observeVisible(), [source]);

  return (
    <section className="scroll-area overflow-auto p-5">
      <div className="mb-2 flex items-center gap-3">
        <Server size={23} className="text-muted-foreground" />
        <h1 className="min-w-0 flex-1 break-words text-lg font-semibold">{device.name}</h1>
        <DeviceMenu device={device} actions={actions} />
      </div>
      <div className="mb-7 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
        <span className="flex items-center gap-2">
          <span className="status-dot" data-status={displayState(device).status} />
          {t(($) => $.common[displayState(device).text])}
        </span>
        {device.lastSeenAt && (
          <span>
            {t(($) => $.devices.lastSeen, {
              time: new Date(device.lastSeenAt).toLocaleString(i18n.resolvedLanguage),
            })}
          </span>
        )}
        {device.release && (
          <span>
            {t(($) => $.devices.releaseVersions, {
              agent: device.release.agentVersion ?? t(($) => $.devices.versionUnknown),
              server: device.release.serverVersion,
            })}
          </span>
        )}
      </div>
      <SessionListErrorSlot
        deviceId={device.id}
        location="detail"
        presentation={covered ? undefined : sessionListErrors}
        className="mb-4 flex items-start gap-2 text-sm text-destructive empty:hidden"
      />
      <Button
        variant="outline"
        className="mb-4"
        onClick={() => actions.navigate(tasksPath({ filter: device.id }))}
      >
        <CalendarClock />
        {t(($) => $.schedules.title)}
      </Button>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">
          {t(($) => $.devices.workspaces, { count: device.snapshot?.workspaces.length ?? 0 })}
        </h2>
        <Button
          variant="outline"
          disabled={device.status !== "online"}
          onClick={() => actions.addWorkspace(device)}
        >
          <FolderPlus />
          {t(($) => $.devices.addWorkspace)}
        </Button>
      </div>
      <div className="divide-y divide-border border-y border-border">
        {device.snapshot?.workspaces.map((w) => (
          <div key={w.id} className="group flex items-center gap-2">
            <WorkspaceMenu
              device={device}
              workspace={w}
              onOpen={() => actions.navigate(workspacePath(device.id, w.id))}
              onAction={actions.openAction}
            >
              <button
                className="flex min-w-0 flex-1 items-center gap-3 py-4 text-left hover:bg-muted"
                onClick={() => actions.navigate(workspacePath(device.id, w.id))}
              >
                <Folder className="shrink-0 text-primary" size={18} />
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium">{w.name}</span>
                  <span
                    className="mt-1 block truncate text-xs text-muted-foreground"
                    title={w.path}
                  >
                    {w.path}
                  </span>
                </span>
                {observation && (
                  <span
                    className="ml-auto shrink-0 text-right text-xs text-muted-foreground"
                    title={t(($) => $.devices.runningTerminals)}
                  >
                    {t(($) => $.devices.terminals, { count: counts[w.id] ?? 0 })}
                    {observationStale && (
                      <span className="block">{t(($) => $.devices.previousObservation)}</span>
                    )}
                  </span>
                )}
              </button>
            </WorkspaceMenu>
          </div>
        ))}
      </div>
    </section>
  );
}
