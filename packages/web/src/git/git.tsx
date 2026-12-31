import { useDeviceDisplayStates } from "../devices/use-device-connection-status";
import { ToolRegion } from "../components/tool-layout";
import { SelectionBar } from "../components/list-selection";
import { useCanHover } from "../lib/use-can-hover";
import { ErrorNotice } from "../components/error-notice";
import { useTranslation } from "react-i18next";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FolderGit2,
  GitBranch,
  RefreshCw,
  Terminal,
} from "lucide-react";
import {
  isGitChangeOnSide,
  type Device,
  type DiscardScope,
  type GitEntry,
  type Repo,
  type Workspace,
} from "@kiteline/shared/protocol";
import { Button } from "../components/ui/button";
import { IconButton } from "../components/icon-button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../components/ui/menu";
import { apiError } from "../lib/api";
import { useCopyFeedback } from "../lib/use-copy-feedback";
import { useDrafts, type DraftStore } from "../files/drafts";
import { hasUnsavedDraft } from "./drafts";
import { fileNavigationView, showFile } from "../files/navigation";
import type { WorkspaceRecord } from "../workspace/memory";
import {
  clearReviewQuery,
  type DiffTarget,
  type ActiveDiff,
  type DiffOpenOptions,
} from "../workspace/pages";
import type { ComparisonSelection } from "./use-comparison";
import type { ChangeSelection } from "./selection";
import { shortOidLength } from "./diff-source-label";
import { useGitStatus } from "./use-status";
import { HistoryView, type HistoryViewHandle } from "./history-view";
import { BranchesView, useBranches } from "./branches-view";
import { CompareView, type CompareViewHandle } from "./compare-view";
import {
  currentRoute,
  type WorkspaceTarget,
  isWorkspaceRoute,
  navigateWorkspace,
  updateWorkspaceQuery,
  useRoute,
} from "../lib/navigation";
import { childPath, parentPath } from "../files/paths";
import { type GitActions, type GitWriteTarget, useGitActivity } from "./actions";
import { DiscardDialog, SelectedChangeActions, type ChangeOperations } from "./change-actions";
import { createChangeActions } from "./selection-actions";
import { GitFeedback } from "./feedback";
import { CommitBox } from "./commit-box";
import { BranchDialog } from "./branch-dialog";
import { RemoteActions } from "./remote-actions";
import { OperationBar } from "./operation-bar";
import { GitViewHeader, type GitView } from "./view-header";
import type { useRepos } from "./use-repos";
import { ChangeSection } from "./change-section";
import { PageFooter } from "./page-footer";
import { createRepoLayout, useRepoLayout, type RepoLayout } from "./use-repo-layout";
import type { RepoReadPrerequisite } from "./use-repos";
import type { WorkspaceStatus } from "../devices/workspace-status";
import { activeProgramWarning } from "./program-warning";

export interface GitBrowseState {
  layout: RepoLayout;
  comparison: ComparisonSelection;
}

export function GitTool({
  memory,
  device,
  workspace,
  selected,
  visible,
  store,
  actions,
  onDiff,
  onOpenContent,
  onTerminal,
  onOpenWorkspace,
  activeDiff,
  saved,
  repositories,
  programStatuses,
}: {
  memory: WorkspaceRecord;
  device: Device;
  workspace: Workspace;
  selected: boolean;
  visible: boolean;
  store: DraftStore;
  actions: GitActions;
  onDiff(repo: Repo, target: DiffTarget, options?: DiffOpenOptions): void;
  onTerminal(): void;
  onOpenWorkspace(target: WorkspaceTarget, origin: string): void;
  onOpenContent(focusContent?: boolean): void;
  activeDiff?: ActiveDiff;
  saved: Map<string, GitBrowseState>;
  repositories: ReturnType<typeof useRepos>;
  programStatuses: ReadonlyMap<string, WorkspaceStatus>;
}): ReactNode {
  const displayState = useDeviceDisplayStates();
  const { t } = useTranslation();

  const route = useRoute();
  const requestedRepo = route.query.repo;
  const deviceState = displayState(device);
  const enabled = deviceState.operable;
  const deviceUnavailable = deviceState.status !== "online";
  const { repos, scan, busy, error, discover, scanComplete } = repositories;
  const selectedRepoId = requestedRepo ?? repositories.defaultRepoId;
  const repo = repos.find((repo) => repo.id === selectedRepoId);
  const activeRepoId = repo?.id;

  const programWarning = activeProgramWarning(t, device, repo, programStatuses);

  useEffect(() => {
    if (route.tool !== "git" || requestedRepo || !activeRepoId) {
      return;
    }

    const current = currentRoute();
    const target = { deviceId: device.id, workspaceId: workspace.id };

    if (current.tool === "git" && isWorkspaceRoute(current, target) && !current.query.repo) {
      updateWorkspaceQuery(target, { repo: activeRepoId }, { replace: true });
    }
  }, [route.tool, requestedRepo, activeRepoId, device.id, workspace.id]);

  function chooseRepo(id: string) {
    navigateWorkspace(
      { deviceId: device.id, workspaceId: workspace.id },
      "git",
      { repo: id, ...clearReviewQuery },
      fileNavigationView(memory),
    );
  }

  function openFile(path: string, focusContent = false) {
    if (!repo) {
      return;
    }

    onOpenContent(focusContent);

    showFile({
      deviceId: device.id,
      workspaceId: workspace.id,
      path: childPath(repo.path, path),
    });
  }

  function locateFile(path: string) {
    if (!repo) {
      return;
    }

    const full = childPath(repo.path, path);

    navigateWorkspace(
      { deviceId: device.id, workspaceId: workspace.id },
      "files",
      {
        folder: parentPath(full),
        reveal: full,
        file: undefined,
        draft: undefined,
        search: undefined,
      },
      fileNavigationView(memory),
    );
  }

  const repoLabel = (path: string) => (path === "." ? t(($) => $.git.workspaceRoot) : path);
  let unavailableMessage: string;

  if (deviceUnavailable) {
    unavailableMessage = t(($) => $.common[deviceState.text]);
  } else if (enabled && (busy || (!scan && !error))) {
    unavailableMessage = t(($) => $.git.discovering);
  } else if (repo) {
    unavailableMessage = t(($) => $.git.bareUnsupported);
  } else if (selectedRepoId && scanComplete) {
    unavailableMessage = t(($) => $.git.repoMissing);
  } else if (selectedRepoId) {
    unavailableMessage = t(($) => $.git.repoNotFoundYet);
  } else if (scanComplete) {
    unavailableMessage = t(($) => $.git.noRepositories);
  } else {
    unavailableMessage = t(($) => $.git.scanIncomplete);
  }

  const picker = (
    <Menu>
      <MenuTrigger
        render={
          <Button
            variant="ghost"
            className="min-w-0 max-w-full justify-start px-1 text-xs"
            title={repo ? repoLabel(repo.path) : undefined}
          />
        }
      >
        <FolderGit2 />
        <span className="min-w-0 truncate">
          {repo ? repoLabel(repo.path) : t(($) => $.git.repository)}
        </span>
        <ChevronDown />
      </MenuTrigger>
      <MenuContent>
        {repos.map((item) => (
          <MenuItem
            key={item.id}
            aria-current={item.id === repo?.id ? "true" : undefined}
            onClick={() => chooseRepo(item.id)}
          >
            <Check className={item.id === repo?.id ? "shrink-0" : "shrink-0 invisible"} />
            <span className="min-w-0 break-all">
              {item.available
                ? repoLabel(item.path)
                : t(($) => $.git.bareRepository, {
                    path: repoLabel(item.path),
                  })}
              {item.linked ? ` · ${t(($) => $.git.worktree)}` : ""}
            </span>
          </MenuItem>
        ))}
        <MenuItem disabled={!enabled || busy} onClick={() => void discover()}>
          <RefreshCw />
          {t(($) => $.git.discover)}
        </MenuItem>
      </MenuContent>
    </Menu>
  );

  return (
    <ToolRegion className={selected ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
      <div className="shrink-0">
        {!repo?.available && !deviceUnavailable && (
          <div className="flex min-h-[var(--workbench-row-height)] shrink-0 items-center gap-2 border-b border-border px-2 max-desk:min-h-11">
            {picker}
          </div>
        )}
        {!deviceUnavailable && repo?.available && !repo.discovered && (
          <p role="status" className="border-b border-border px-4 py-2 text-xs">
            {t(($) => (busy ? $.git.discovering : $.git.repoNotFoundYet))}
          </p>
        )}
        {(repo?.available || !deviceUnavailable) && !!(!!error || !!scan?.issues.length) && (
          <div className="max-h-36 shrink-0 overflow-auto border-b border-border px-4 py-2 text-xs text-destructive">
            {!!error && (
              <div role="alert">
                <ErrorNotice error={error} />
              </div>
            )}
            {scan?.issues.map((item, i) => (
              <div key={i} className="break-all">
                {item.path}: <ErrorNotice error={apiError(item.error, "failed")} />
              </div>
            ))}
          </div>
        )}
        {!deviceUnavailable && scan && !scan.complete && (
          <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-1 text-xs">
            <span>
              {enabled && busy ? t(($) => $.git.discovering) : t(($) => $.git.scanIncomplete)}
            </span>
            <Button variant="ghost" disabled={!enabled || busy} onClick={() => void discover()}>
              {t(($) => $.git.continueScan)}
            </Button>
          </div>
        )}
      </div>
      {repo?.available ? (
        <RepoView
          key={repo.id}
          {...{
            device,
            workspace,
            repo,
            visible,
            enabled,
            ready: enabled && repo.discovered,
            discovery: repositories.read,
            actions,
            store,
            picker,
            onDiff,
            onTerminal,
            onOpenWorkspace,
            saved,
            programWarning,
          }}
          activeDiff={activeDiff?.repoId === repo.id ? activeDiff : undefined}
          singleRepository={repos.length === 1}
          onRediscover={() => void discover()}
          onFile={openFile}
          onLocate={locateFile}
        />
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4 text-sm text-muted-foreground">
          <p role="status">{unavailableMessage}</p>
          {!deviceUnavailable && (
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" disabled={!enabled || busy} onClick={() => void discover()}>
                <RefreshCw />
                {t(($) => $.git.discover)}
              </Button>
              <Button variant="outline" onClick={onTerminal}>
                <Terminal />
                {t(($) => $.git.useTerminal)}
              </Button>
            </div>
          )}
        </div>
      )}
    </ToolRegion>
  );
}

function RepoView({
  device,
  workspace,
  repo,
  visible,
  enabled,
  ready,
  discovery,
  onFile,
  onLocate,
  actions,
  store,
  picker,
  singleRepository,
  onRediscover,
  activeDiff,
  onDiff,
  onTerminal,
  onOpenWorkspace,
  saved,
  programWarning,
}: {
  device: Device;
  workspace: Workspace;
  repo: Repo;
  visible: boolean;
  enabled: boolean;
  ready: boolean;
  discovery: RepoReadPrerequisite;
  onFile: (path: string, focusContent?: boolean) => void;
  onLocate: (path: string) => void;
  actions: GitActions;
  store: DraftStore;
  picker: ReactNode;
  singleRepository: boolean;
  onRediscover(): void;
  activeDiff?: ActiveDiff;
  onDiff(repo: Repo, target: DiffTarget, options?: DiffOpenOptions): void;
  onTerminal(): void;
  onOpenWorkspace(target: WorkspaceTarget, origin: string): void;
  saved: Map<string, GitBrowseState>;
  programWarning?: string;
}): ReactNode {
  const { t, i18n } = useTranslation();

  const hover = useCanHover();
  const tabbed = !hover;

  const actionTarget: GitWriteTarget = {
    deviceId: device.id,
    workspaceId: workspace.id,
    repoId: repo.id,
    commonDir: repo.commonDir,
  };

  const activity = useGitActivity(actions, actionTarget);
  const state = useGitStatus(repo.id, discovery);

  const [browsing] = useState(() => {
    const value = saved.get(repo.id) ?? {
      layout: createRepoLayout(),
      comparison: {},
    };

    saved.set(repo.id, value);

    return value;
  });

  const {
    layout,
    changeList,
    changeRows,
    maximumHeight,
    resizable,
    resize,
    changesVisible,
    historyVisible,
    branchesVisible,
    compareVisible,
    selectView,
    toggleChanges,
    toggleReading,
  } = useRepoLayout(browsing, tabbed);

  const panes = useRef<HTMLDivElement>(null);
  const historyReader = useRef<HistoryViewHandle>(null);

  const branches = useBranches({
    ...actionTarget,
    active: visible && ready && (branchesVisible || historyVisible),
    discovery,
    resource: activity,
  });

  const comparisonReader = useRef<CompareViewHandle>(null);
  const [comparison, setComparison] = useState(browsing.comparison);

  const selectTarget = (next: DiffTarget, options?: DiffOpenOptions): void =>
    onDiff(repo, next, options);

  const { value, selected, setSelected } = state;
  const [touchMode, setTouchMode] = useState(false);
  const selecting = !hover && (touchMode || selected.length > 1);
  const selectedSide = selected[0]?.side;
  const showSelection = selecting || selected.length > 1 || state.notice.length > 0;
  const [discarding, setDiscarding] = useState<{ paths: string[]; scope: DiscardScope }>();
  const [branchStart, setBranchStart] = useState<string>();
  const [terminalOpen, setTerminalOpen] = useState(false);
  const drafts = useDrafts(store);
  const request = actions.pending(actionTarget);
  const disabled = !ready || !!request;

  const changeActions = createChangeActions({
    actions,
    target: actionTarget,
    store,
    repoPath: repo.path,
    selected,
    consume: state.consume,
  });

  function refreshView(view: GitView): void {
    void state.load({ mode: "refresh" });
    if (view === "history") {
      historyReader.current?.refresh();
    }

    if (view === "branches" || view === "history") {
      void branches.refresh();
    }

    if (view === "compare") {
      comparisonReader.current?.refresh();
    }
  }

  const createBranch =
    value?.head.oid && !disabled ? () => setBranchStart(value.head.oid!) : undefined;

  function clearSelection(): void {
    setSelected([]);
    setTouchMode(false);
  }

  function startSelection(next: ChangeSelection[]): void {
    setSelected(next);
    setTouchMode(true);
  }

  const selectedPaths = new Set(selected.map((item) => item.path));

  const chosen =
    selectedSide &&
    value?.entries.filter(
      (entry): entry is GitEntry & { path: string } =>
        entry.path !== undefined &&
        selectedPaths.has(entry.path) &&
        isGitChangeOnSide(entry, selectedSide),
    );

  const operations: ChangeOperations = {
    disabled,
    onIndex(changes, method) {
      if (hover && changeList.current) {
        changeList.current.dataset.staged = "";
      }

      void changeActions.index(changes, method);
    },
    onDiscard: (paths, scope) => setDiscarding({ paths, scope }),
  };

  const branchLabel: string =
    value?.branch ?? value?.head.oid?.slice(0, shortOidLength) ?? t(($) => $.common.git);

  const branchButton: ReactNode = (
    <button
      className="flex h-full min-w-0 flex-1 items-center gap-1 pl-1 text-xs"
      title={[value?.branch, value?.upstream, value?.head.oid].filter(Boolean).join(" · ")}
      onClick={() => selectView("branches")}
    >
      <GitBranch size={14} className="shrink-0" />
      <span className="min-w-0 truncate">{branchLabel}</span>
      {!showSelection && !!value?.ahead && (
        <span className="shrink-0 text-xs">
          ↑{value.ahead.toLocaleString(i18n.resolvedLanguage)}
        </span>
      )}
      {!showSelection && !!value?.behind && (
        <span className="shrink-0 text-xs">
          ↓{value.behind.toLocaleString(i18n.resolvedLanguage)}
        </span>
      )}
    </button>
  );

  return (
    <>
      <div className="git-toolbar shrink-0">
        {showSelection ? (
          <SelectionBar
            count={selected.length}
            removed={state.notice.length}
            onCancel={clearSelection}
          >
            {branchButton}
            {selectedSide && !!chosen?.length && (
              <SelectedChangeActions {...operations} side={selectedSide} entries={chosen} />
            )}
          </SelectionBar>
        ) : (
          <div className="list-toolbar hide-on-keyboard flex items-center gap-1 border-b border-border px-1 text-xs">
            {!singleRepository && (
              <div className="repo-picker flex h-full min-w-0 max-w-[36%] items-center">
                {picker}
              </div>
            )}
            {branchButton}
            <RemoteActions
              hover={hover}
              target={actionTarget}
              actions={actions}
              active={visible && !disabled}
              head={value?.head}
              upstream={value?.upstream}
              discovery={discovery}
              programWarning={programWarning}
            >
              {singleRepository && (
                <MenuItem disabled={!enabled} onClick={onRediscover}>
                  <RefreshCw />
                  {t(($) => $.git.discover)}
                </MenuItem>
              )}
              {!hover && (
                <MenuItem
                  onClick={() => {
                    selectView("changes");
                    startSelection([]);
                  }}
                >
                  {t(($) => $.common.multiSelect)}
                </MenuItem>
              )}
            </RemoteActions>
          </div>
        )}
        {tabbed && (
          <GitViewHeader
            view={layout.view}
            count={value?.totalCount}
            disabled={!ready}
            onView={selectView}
            onRefresh={() => refreshView(layout.view)}
            onCreateBranch={layout.view === "branches" ? createBranch : undefined}
          />
        )}
        {!!state.error && (
          <div role="alert" className="border-b border-border px-4 py-2 text-xs text-destructive">
            <ErrorNotice error={state.error} />
          </div>
        )}
        <GitFeedback
          actions={actions}
          target={actionTarget}
          onLocate={onLocate}
          onTerminal={() => setTerminalOpen(true)}
        />
        {value?.operation && (
          <OperationBar
            operation={value.operation}
            target={actionTarget}
            actions={actions}
            disabled={disabled}
            onTerminal={() => setTerminalOpen(true)}
            programWarning={programWarning}
          />
        )}
      </div>
      <div ref={panes} className="git-panes flex min-h-0 flex-1 flex-col">
        <section
          aria-label={t(($) => $.git.changes)}
          className={tabbed && !changesVisible ? "hidden" : "flex min-h-0 flex-col"}
          style={{ maxHeight: maximumHeight, flexGrow: changesVisible && !maximumHeight ? 1 : 0 }}
        >
          {!tabbed && (
            <div className="list-toolbar list-heading hide-on-keyboard flex items-center border-b border-border bg-muted px-1 text-xs">
              <button
                className="flex h-full min-w-0 flex-1 items-center gap-1 text-left"
                aria-expanded={layout.changesOpen}
                aria-label={t(
                  ($) => (layout.changesOpen ? $.common.collapseNamed : $.common.expandNamed),
                  { name: t(($) => $.git.changes) },
                )}
                onClick={toggleChanges}
              >
                <span className="flex size-5 shrink-0 items-center justify-center">
                  {layout.changesOpen ? (
                    <ChevronDown className="size-4" />
                  ) : (
                    <ChevronRight className="size-4" />
                  )}
                </span>
                {value?.totalCount === 0 ? t(($) => $.git.noChanges) : t(($) => $.git.changes)}
                {!!value?.totalCount && (
                  <span className="text-muted-foreground">
                    {value.totalCount.toLocaleString(i18n.resolvedLanguage)}
                  </span>
                )}
              </button>
              {layout.changesOpen && (
                <IconButton
                  label={t(($) => $.git.refresh)}
                  disabled={!ready}
                  onClick={() => refreshView("changes")}
                >
                  <RefreshCw />
                </IconButton>
              )}
            </div>
          )}
          <div className={changesVisible ? "flex min-h-0 grow" : "hidden"}>
            <aside
              className="flex min-h-0 w-full flex-1 flex-col overflow-auto"
              aria-label={t(($) => $.git.changeList)}
            >
              <div
                ref={changeList}
                className="git-changes scroll-area min-h-0 grow overflow-auto"
                onPointerMove={(event) => {
                  if (event.movementX || event.movementY) {
                    delete event.currentTarget.dataset.staged;
                  }
                }}
              >
                <div ref={changeRows}>
                  {!value && state.busy && (
                    <p role="status" className="px-4 py-3 text-xs text-muted-foreground">
                      {t(($) => $.common.reading)}
                    </p>
                  )}
                  {value &&
                    (["conflict", "staged", "worktree"] as const).map((side) => (
                      <ChangeSection
                        key={side}
                        status={value}
                        side={side}
                        selected={selected}
                        activeDiff={visible && changesVisible ? activeDiff : undefined}
                        {...operations}
                        hover={hover}
                        selecting={selecting}
                        hasUnsavedDraft={(path) =>
                          hasUnsavedDraft(drafts, actionTarget, repo.path, [path])
                        }
                        onSelect={setSelected}
                        onCancel={clearSelection}
                        onStartSelection={startSelection}
                        onFile={onFile}
                        onTarget={selectTarget}
                      />
                    ))}
                </div>
              </div>
              {(!!value?.offset || value?.nextOffset !== undefined) && (
                <PageFooter
                  summary={
                    value && (
                      <>
                        {value.entries.length
                          ? `${(value.offset + 1).toLocaleString(i18n.resolvedLanguage)}–${(value.offset + value.entries.length).toLocaleString(i18n.resolvedLanguage)}`
                          : "0"}{" "}
                        / {value.totalCount.toLocaleString(i18n.resolvedLanguage)}
                      </>
                    )
                  }
                  previousLabel={t(($) => $.git.previousPage)}
                  previousDisabled={!ready || !value?.offset || state.busy}
                  onPrevious={state.previous}
                  nextLabel={t(($) => $.git.nextPage)}
                  nextDisabled={!ready || value?.nextOffset === undefined || state.busy}
                  onNext={state.next}
                />
              )}
              <CommitBox
                draft={activity.message}
                status={value}
                branch={branchLabel}
                disabled={disabled || state.busy}
                onCommit={(params) => void actions.run(actionTarget, "git.commit", params)}
              />
            </aside>
          </div>
        </section>
        {resizable && (
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="horizontal"
            aria-label={t(($) => $.git.resizeViews)}
            className="z-10 -my-0.5 h-1 shrink-0 cursor-row-resize touch-none bg-border hover:bg-primary focus-visible:bg-primary"
            onPointerDown={(event) => {
              if (event.button === 0) {
                event.preventDefault();
                event.currentTarget.setPointerCapture(event.pointerId);
              }
            }}
            onPointerMove={(event) => {
              const panel = panes.current;

              if (panel && event.currentTarget.hasPointerCapture(event.pointerId)) {
                resize(event.clientY - panel.getBoundingClientRect().top);
              }
            }}
            onKeyDown={(event) => {
              const panel = panes.current;

              if (!panel || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) {
                return;
              }

              event.preventDefault();

              const height =
                event.currentTarget.getBoundingClientRect().top - panel.getBoundingClientRect().top;

              const step = 10;

              resize(height + (event.key === "ArrowDown" ? step : -step));
            }}
          />
        )}
        <section
          aria-label={t(($) => $.git.views)}
          className={
            tabbed && layout.view === "changes" ? "hidden" : "flex min-h-0 flex-1 flex-col"
          }
        >
          {!tabbed && (
            <GitViewHeader
              views={["history", "branches", "compare"]}
              view={layout.readingView}
              disabled={!ready}
              onView={selectView}
              open={layout.readingOpen}
              onToggle={toggleReading}
              onRefresh={() => refreshView(layout.readingView)}
              onCreateBranch={layout.readingView === "branches" ? createBranch : undefined}
            />
          )}
          <div className={historyVisible ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
            {!!branches.error && (
              <div role="alert" className="px-2 py-1 text-xs text-destructive">
                <ErrorNotice error={branches.error} />
              </div>
            )}
            <HistoryView
              ref={historyReader}
              deviceId={device.id}
              workspaceId={workspace.id}
              repoId={repo.id}
              active={visible && ready && historyVisible}
              branches={branches.items}
              discovery={discovery}
              resource={activity}
              headOid={value?.head.oid}
              activeDiff={activeDiff}
              onTarget={selectTarget}
              onBranch={disabled ? undefined : setBranchStart}
            />
          </div>
          <div className={branchesVisible ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
            <BranchesView
              branches={branches}
              target={actionTarget}
              rootPath={repo.rootPath}
              workspaces={device.snapshot?.workspaces ?? []}
              onOpenWorkspace={onOpenWorkspace}
              active={visible && ready && branchesVisible}
              actions={actions}
              programWarning={programWarning}
            />
          </div>
          <div className={compareVisible ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
            <CompareView
              ref={comparisonReader}
              deviceId={device.id}
              workspaceId={workspace.id}
              repoId={repo.id}
              active={visible && ready && compareVisible}
              discovery={discovery}
              resource={activity}
              selection={comparison}
              onSelect={(next) => {
                browsing.comparison = next;
                setComparison(next);
              }}
              activeDiff={activeDiff}
              onTarget={selectTarget}
            />
          </div>
        </section>
      </div>
      {discarding && (
        <DiscardDialog
          ready={ready}
          visible={visible}
          discovery={discovery}
          resource={activity}
          target={actionTarget}
          {...discarding}
          programWarning={programWarning}
          onDiscard={(review) => {
            void changeActions.discard(review, discarding.scope);
          }}
          onLocate={onLocate}
          onClose={() => setDiscarding(undefined)}
        />
      )}
      {branchStart && (
        <BranchDialog
          target={actionTarget}
          actions={actions}
          startOid={branchStart}
          programWarning={programWarning}
          onClose={() => setBranchStart(undefined)}
        />
      )}
      <Dialog open={terminalOpen} onOpenChange={setTerminalOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t(($) => $.common.terminal)}</DialogTitle>
          </DialogHeader>
          <div className="min-h-0 overflow-auto p-5">
            <RepoTerminalTarget {...{ device, workspace, repo }} />
          </div>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>
              {t(($) => $.common.cancel)}
            </DialogClose>
            <Button
              onClick={() => {
                setTerminalOpen(false);
                onTerminal();
              }}
            >
              {t(($) => $.git.openWorkspaceTerminal)}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function RepoTerminalTarget({
  device,
  workspace,
  repo,
}: {
  device: Device;
  workspace: Workspace;
  repo: Repo;
}) {
  const { t } = useTranslation();
  const { copy, copied, error, pending } = useCopyFeedback();

  return (
    <div className="space-y-2 text-xs">
      <p className="break-all text-muted-foreground">
        {device.name} · {workspace.name}
      </p>
      <p className="break-all">
        {t(($) => $.git.terminalTarget, {
          path: repo.path === "." ? t(($) => $.git.workspaceRoot) : repo.path,
        })}
      </p>
      <p className="select-text break-all font-mono whitespace-pre-wrap">{repo.rootPath}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" disabled={pending} onClick={() => void copy(repo.rootPath)}>
          <Copy />
          {t(($) => $.git.copyRepositoryPath)}
        </Button>
        {copied === repo.rootPath && (
          <span role="status" className="text-muted-foreground">
            {t(($) => $.common.copied)}
          </span>
        )}
      </div>
      {error?.id === repo.rootPath && (
        <div role="alert">
          <ErrorNotice error={error.error} />
        </div>
      )}
    </div>
  );
}
