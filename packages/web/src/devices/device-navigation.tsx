import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, Circle, Plus, Search, Server, X } from "lucide-react";
import { useRef, useState, type ReactElement } from "react";
import type { Device } from "@kiteline/shared/protocol";
import { IconButton } from "../components/icon-button";
import { Input } from "../components/ui/input";
import { TerminalRoster, type RosterNavigation } from "./workspace-badge";
import type { WorkspaceStatus } from "./workspace-status";
import { isPointerClick } from "../lib/activation";
import { devicePath, workspaceDestination, type WorkspaceTool } from "../lib/navigation";
import { isDirty, useDrafts, type DraftStore } from "../files/drafts";
import type { DeviceActions } from "./device-actions";
import { DeviceMenu } from "./device-menu";
import { WorkspaceMenu } from "./workspace-menu";
import { useDeviceDisplayStates } from "./use-device-connection-status";

export function DeviceNavigation({
  devices,
  deviceId,
  workspaceId,
  tool,
  drafts,
  statuses,
  rosterNavigation,
  actions,
  onBind,
}: {
  devices: Device[];
  deviceId?: string;
  workspaceId?: string;
  tool?: WorkspaceTool;
  drafts: DraftStore;
  statuses: ReadonlyMap<string, WorkspaceStatus>;
  rosterNavigation: RosterNavigation;
  actions: DeviceActions;
  onBind: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const displayState = useDeviceDisplayStates();
  const openDrafts = useDrafts(drafts);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const searchButton = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const visibleCollapsed = query.trim() ? [] : collapsed;

  function closeSearch() {
    setSearchOpen(false);
    setQuery("");
    searchButton.current?.focus();
  }

  const filter = query.trim().toLowerCase();

  const matches = devices
    .map((device) => ({
      device,
      workspaces: (device.snapshot?.workspaces ?? []).filter(
        (workspace) =>
          workspace.name.toLowerCase().includes(filter) ||
          workspace.path.toLowerCase().includes(filter),
      ),
    }))
    .filter(({ workspaces }) => !filter || workspaces.length > 0);

  const matchingWorkspaces = matches.flatMap(({ device, workspaces }) =>
    workspaces.map((workspace) => ({ device, workspace })),
  );

  return (
    <nav aria-label={t(($) => $.shell.deviceWorkspaces)} className="space-y-1 p-2">
      <div className="flex items-center justify-between gap-1 px-1">
        <button
          className="flex-1 text-left text-xs font-medium text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={(event) => actions.navigate("/devices", { keyboard: event.detail === 0 })}
        >
          {t(($) => $.shell.deviceWorkspaces)}
        </button>
        <IconButton
          label={t(($) => $.devices.bind)}
          onClick={() => {
            onBind();
          }}
        >
          <Plus />
        </IconButton>
        <IconButton
          ref={searchButton}
          label={t(($) =>
            searchOpen ? $.devices.closeWorkspaceFilter : $.devices.filterWorkspaces,
          )}
          aria-expanded={searchOpen}
          aria-controls="workspace-filter"
          onClick={() => {
            if (searchOpen) {
              closeSearch();
            } else {
              setSearchOpen(true);
            }
          }}
        >
          <Search />
        </IconButton>
      </div>
      {searchOpen && (
        <div className="flex items-center gap-1 pb-2">
          <Input
            id="workspace-filter"
            ref={input}
            autoFocus
            value={query}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-label={t(($) => $.devices.filterWorkspaces)}
            placeholder={t(($) => $.devices.filterWorkspacesHint)}
            className="min-w-0 text-xs"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.stopPropagation();
                closeSearch();
              }

              if (
                event.key === "Enter" &&
                !event.nativeEvent.isComposing &&
                filter &&
                matchingWorkspaces.length === 1
              ) {
                event.preventDefault();
                const { device, workspace } = matchingWorkspaces[0]!;

                actions.navigate(
                  workspaceDestination(
                    { deviceId: device.id, workspaceId: workspace.id },
                    tool ?? "terminal",
                  ),
                  { keyboard: true },
                );
              }
            }}
          />
          {query && (
            <IconButton
              label={t(($) => $.devices.clearWorkspaceFilter)}
              onClick={() => {
                setQuery("");
                input.current?.focus();
              }}
            >
              <X />
            </IconButton>
          )}
        </div>
      )}
      {filter && matches.length === 0 && (
        <p className="px-2 py-4 text-sm text-muted-foreground">
          {t(($) => $.devices.noMatchingWorkspaces)}
        </p>
      )}
      {matches.map(({ device, workspaces }) => (
        <div key={device.id}>
          <div
            className={`flex items-center rounded ${deviceId === device.id && !tool ? "bg-primary-soft" : ""}`}
          >
            <IconButton
              label={t(
                ($) =>
                  visibleCollapsed.includes(device.id)
                    ? $.common.expandNamed
                    : $.common.collapseNamed,
                {
                  name: device.name,
                },
              )}
              className="size-6 max-desk:w-8"
              aria-expanded={!visibleCollapsed.includes(device.id)}
              disabled={!!filter}
              onClick={() =>
                setCollapsed((previous) =>
                  previous.includes(device.id)
                    ? previous.filter((id) => id !== device.id)
                    : [...previous, device.id],
                )
              }
            >
              {visibleCollapsed.includes(device.id) ? <ChevronRight /> : <ChevronDown />}
            </IconButton>
            <DeviceMenu device={device} actions={actions}>
              <button
                className={`sidebar-item flex min-h-9 min-w-0 flex-1 items-center gap-1.5 rounded text-left text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring max-desk:min-h-11 max-desk:text-sm ${deviceId === device.id && !tool ? "" : "hover:bg-muted"} ${device.status === "online" ? "" : "text-muted-foreground/70"}`}
                aria-description={t(($) => $.common[displayState(device).text])}
                onClick={(event) =>
                  actions.navigate(devicePath(device.id), { keyboard: event.detail === 0 })
                }
              >
                <Server size={15} className="shrink-0 opacity-70" />
                <span
                  className="min-w-0 flex-1 truncate max-desk:whitespace-normal max-desk:break-all"
                  title={device.name}
                >
                  {device.name}
                </span>
              </button>
            </DeviceMenu>
            <DeviceMenu
              device={device}
              actions={actions}
              triggerClassName="workspace-navigation-more"
            />
          </div>
          {!visibleCollapsed.includes(device.id) &&
            workspaces.map((workspace) => {
              const status: WorkspaceStatus | undefined = statuses.get(
                `${device.id}/${workspace.id}`,
              );

              const selected: boolean = deviceId === device.id && workspaceId === workspace.id;

              const pathMatches: boolean =
                filter.length > 0 && workspace.path.toLowerCase().includes(filter);

              const unsaved: boolean = openDrafts.some(
                (draft) =>
                  draft.deviceId === device.id &&
                  draft.workspaceId === workspace.id &&
                  isDirty(draft),
              );

              const path = workspaceDestination(
                { deviceId: device.id, workspaceId: workspace.id },
                tool ?? "terminal",
              );

              return (
                <TerminalRoster
                  key={workspace.id}
                  workspace={workspace.name}
                  terminals={status?.terminals ?? []}
                  navigation={rosterNavigation}
                >
                  {(roster) => (
                    <WorkspaceMenu
                      navigation
                      device={device}
                      workspace={workspace}
                      onOpen={() => actions.navigate(path)}
                      onAction={actions.openAction}
                      onMenuOpenChange={roster.onMenuOpenChange}
                      accessory={roster.badge}
                    >
                      <div
                        className={`workspace-entry flex min-w-0 flex-1 items-center rounded border-l-2 ${selected ? "border-primary bg-primary-soft text-primary" : "border-transparent hover:bg-muted"}`}
                      >
                        {roster.runningButton}
                        <button
                          {...roster.buttonGuard}
                          aria-current={selected ? "page" : undefined}
                          className={`sidebar-item flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded pr-1 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring ${device.status === "online" ? "" : "text-muted-foreground/70"}`}
                          onClick={(event) => {
                            roster.dismissForNavigation();
                            actions.navigate(path, { keyboard: !isPointerClick(event) });
                          }}
                        >
                          <span
                            className="min-w-0 flex-1"
                            title={roster.showTitle ? workspace.name : undefined}
                          >
                            <span className="block truncate">{workspace.name}</span>
                            {pathMatches && (
                              <span
                                className="block whitespace-normal break-all text-xs text-muted-foreground"
                                title={roster.showTitle ? workspace.path : undefined}
                              >
                                {workspace.path}
                              </span>
                            )}
                          </span>
                          {unsaved && (
                            <Circle
                              size={7}
                              fill="currentColor"
                              aria-label={t(($) => $.files.unsaved)}
                            />
                          )}
                        </button>
                      </div>
                    </WorkspaceMenu>
                  )}
                </TerminalRoster>
              );
            })}
        </div>
      ))}
    </nav>
  );
}
