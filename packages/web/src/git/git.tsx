import { useDeviceDisplayStates } from "../devices/use-device-connection-status";
import { Group, Panel, Separator } from "react-resizable-panels";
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
  Plus,
  RefreshCw,
  Terminal,
} from "lucide-react";
import type {
  Device,
  DiscardScope,
  GitChangeSide,
  GitEntry,
  Repo,
  Workspace,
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
import { useMobile } from "../lib/use-mobile";
import { apiError } from "../lib/api";
import { useCopyFeedback } from "../lib/use-copy-feedback";
import { useDrafts, type DraftStore } from "../files/drafts";
import { hasUnsavedDraft } from "./drafts";
import { fileNavigationView, showFile } from "../files/navigation";
import type { WorkspaceRecord } from "../workspace/memory";
import { type DiffTarget } from "./diff-view";
import { selectionOf } from "./selection";
import { useGitStatus } from "./use-status";
import { HistoryView, type HistorySelection, type HistoryViewHandle } from "./history-view";
import { BranchesView, type BranchesViewHandle } from "./branches-view";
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
import { type GitActions, useGitActivity } from "./actions";
import { DiscardDialog } from "./change-actions";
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
import { programWarningMessage, programWarningTerminalNames } from "./program-warning";

export interface GitBrowseState {
  layout: RepoLayout;
  history: HistorySelection;
  comparison?: { baseRef?: string };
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
  onDiff(repo: Repo, target: DiffTarget, focusContent?: boolean): void;
  onTerminal(): void;
  onOpenWorkspace(target: WorkspaceTarget, origin: string): void;
  onOpenContent(focusContent?: boolean): void;
  activeDiff?: { repoId: string; target: DiffTarget };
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

  const programNames = repo
    ? programWarningTerminalNames({
        deviceId: device.id,
        repoRootPath: repo.rootPath,
        workspaces: device.snapshot?.workspaces ?? [],
        statuses: programStatuses,
        os: device.environment?.os,
      })
    : [];

  const programWarning = programWarningMessage(t, programNames);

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
    updateWorkspaceQuery(
      { deviceId: device.id, workspaceId: workspace.id },
      { repo: id },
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
    <div className={selected ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
      <div className="shrink-0">
        {!repo?.available && !deviceUnavailable && (
          <div className="flex min-h-10 shrink-0 items-center gap-2 border-b border-border px-2 max-desk:min-h-11">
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
          target={activeDiff?.repoId === repo.id ? activeDiff.target : undefined}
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
    </div>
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
  target,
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
  target?: DiffTarget;
  onDiff(repo: Repo, target: DiffTarget, focusContent?: boolean): void;
  onTerminal(): void;
  onOpenWorkspace(target: WorkspaceTarget, origin: string): void;
  saved: Map<string, GitBrowseState>;
  programWarning?: string;
}): ReactNode {
  const { t, i18n } = useTranslation();

  const mobile = useMobile();
  const actionTarget = { deviceId: device.id, workspaceId: workspace.id, repoId: repo.id };
  const activity = useGitActivity(actions, actionTarget);
  const state = useGitStatus(repo.id, discovery);

  const [browsing] = useState(() => {
    const value = saved.get(repo.id) ?? {
      layout: createRepoLayout(),
      history: {},
    };

    saved.set(repo.id, value);

    return value;
  });

  const {
    layout,
    split,
    resizable,
    collapsedHeight,
    changesPanel,
    readingPanel,
    changesVisible,
    historyVisible,
    branchesVisible,
    compareVisible,
    selectView,
    toggleChanges,
    toggleReading,
    onLayoutChanged,
  } = useRepoLayout(browsing, mobile);

  const historyReader = useRef<HistoryViewHandle>(null);
  const branchesReader = useRef<BranchesViewHandle>(null);
  const comparisonReader = useRef<CompareViewHandle>(null);

  browsing.comparison ??= {};
  const selectTarget = (next: DiffTarget, focusContent = false) => onDiff(repo, next, focusContent);
  const { value, selected, setSelected } = state;
  const [discarding, setDiscarding] = useState<{ paths: string[]; scope: DiscardScope }>();
  const [branchStart, setBranchStart] = useState<string>();
  const [terminalOpen, setTerminalOpen] = useState(false);
  const drafts = useDrafts(store);
  const disabled = !ready || !!activity.request;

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

    if (view === "branches") {
      branchesReader.current?.refresh();
    }

    if (view === "compare") {
      comparisonReader.current?.refresh();
    }
  }

  const createBranch =
    value?.head.oid && !disabled ? () => setBranchStart(value.head.oid!) : undefined;

  const select = (entry: GitEntry, side: GitChangeSide) => {
    if (entry.path === undefined) {
      return;
    }

    const item = selectionOf(entry, side);

    setSelected((old) =>
      old.some((x) => x.path === item.path && x.side === side)
        ? old.filter((x) => x.path !== item.path || x.side !== side)
        : [...old, item],
    );
  };

  const branchLabel =
    value?.branch ?? (value?.head.oid ? value.head.oid.slice(0, 8) : t(($) => $.common.git));

  const counts = (
    <>
      {!!value?.ahead && (
        <span className="shrink-0 text-xs">
          ↑{value.ahead.toLocaleString(i18n.resolvedLanguage)}
        </span>
      )}
      {!!value?.behind && (
        <span className="shrink-0 text-xs">
          ↓{value.behind.toLocaleString(i18n.resolvedLanguage)}
        </span>
      )}
    </>
  );

  return (
    <>
      <div className="shrink-0">
        <div className="flex min-h-10 shrink-0 items-center border-b border-border px-2 max-desk:min-h-11">
          {picker}
        </div>
        <div className="grid min-h-10 shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-1 border-b border-border px-2 max-desk:min-h-11">
          <button
            className="flex min-h-8 min-w-0 flex-col items-start justify-center text-xs max-desk:min-h-11"
            title={[value?.branch, value?.upstream, value?.head.oid].filter(Boolean).join(" · ")}
            onClick={() => selectView("branches")}
          >
            <>
              <span className="flex w-full min-w-0 items-center gap-2 leading-4">
                <GitBranch size={15} className="shrink-0" />
                <span className="min-w-0 truncate">{branchLabel}</span>
              </span>
              {(value?.upstream || value?.ahead || value?.behind) && (
                <span className="flex w-full min-w-0 items-center gap-2 leading-4">
                  {value?.upstream && <span className="min-w-0 truncate">{value.upstream}</span>}
                  {counts}
                </span>
              )}
            </>
          </button>
          <div className="flex items-center gap-1">
            {mobile && layout.view === "branches" && (
              <IconButton
                label={t(($) => $.git.createBranch)}
                disabled={!ready}
                onClick={createBranch}
              >
                <Plus />
              </IconButton>
            )}
            <RemoteActions
              target={actionTarget}
              actions={actions}
              active={visible && ready}
              head={value?.head}
              discovery={discovery}
              programWarning={programWarning}
            />
          </div>
        </div>
        {mobile && (
          <GitViewHeader
            view={layout.view}
            count={value?.totalCount}
            disabled={!ready}
            onView={selectView}
            onRefresh={() => refreshView(layout.view)}
          />
        )}
        {!!(state.error || state.notice.length) && (
          <div
            role={state.error ? "alert" : "status"}
            className={`border-b border-border px-4 py-2 text-xs ${state.error ? "text-destructive" : "text-muted-foreground"}`}
          >
            {state.error ? (
              <ErrorNotice error={state.error} />
            ) : (
              t(($) => $.git.selectionCleared, { count: state.notice.length })
            )}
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
            disabled={!ready}
            onTerminal={() => setTerminalOpen(true)}
            programWarning={programWarning}
          />
        )}
      </div>
      <Group
        groupRef={split}
        orientation="vertical"
        disabled={!resizable}
        className="git-panes min-h-0 flex-1"
        data-mobile={mobile}
        style={
          collapsedHeight === undefined ? undefined : { flex: "none", height: collapsedHeight }
        }
        onLayoutChanged={onLayoutChanged}
      >
        <Panel id="git-changes" {...changesPanel} className="flex min-h-0 flex-col">
          <section
            aria-label={t(($) => $.git.changes)}
            className={mobile && !changesVisible ? "hidden" : "flex min-h-0 flex-1 flex-col"}
          >
            {!mobile && (
              <div className="flex min-h-9 shrink-0 items-center border-b border-border bg-muted px-2 text-xs">
                <button
                  className="flex min-h-9 min-w-0 flex-1 items-center gap-1 text-left"
                  aria-expanded={layout.changesOpen}
                  aria-label={t(
                    ($) => (layout.changesOpen ? $.common.collapseNamed : $.common.expandNamed),
                    { name: t(($) => $.git.changes) },
                  )}
                  onClick={toggleChanges}
                >
                  <span className="flex size-8 shrink-0 items-center justify-center">
                    {layout.changesOpen ? (
                      <ChevronDown className="size-4" />
                    ) : (
                      <ChevronRight className="size-4" />
                    )}
                  </span>
                  {t(($) => $.git.changes)}
                  {value?.totalCount !== undefined && (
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
            <div className={changesVisible ? "flex min-h-0 flex-1" : "hidden"}>
              <aside
                className="flex min-h-0 w-full flex-1 flex-col"
                aria-label={t(($) => $.git.changeList)}
              >
                <div className="scroll-area min-h-0 flex-1 overflow-auto">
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
                        target={target}
                        disabled={disabled}
                        hasUnsavedDraft={(path) =>
                          hasUnsavedDraft(drafts, actionTarget, repo.path, [path])
                        }
                        onSelect={select}
                        onIndex={changeActions.index}
                        onDiscard={(paths, scope) => setDiscarding({ paths, scope })}
                        onFile={onFile}
                        onTarget={selectTarget}
                      />
                    ))}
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
                  target={actionTarget}
                  actions={actions}
                  status={value}
                  mobile={mobile}
                  repoPath={repo.path}
                  offline={!enabled}
                  writing={!!activity.request}
                  reading={state.busy || (enabled && !ready)}
                />
              </aside>
            </div>
          </section>
        </Panel>
        <Separator
          className="split-divider git-divider"
          hidden={!resizable}
          aria-label={t(($) => $.git.resizeViews)}
        />
        <Panel id="git-reading" {...readingPanel} className="flex min-h-0 flex-col">
          <section
            aria-label={t(($) => $.git.views)}
            className={
              mobile && layout.view === "changes" ? "hidden" : "flex min-h-0 flex-1 flex-col"
            }
          >
            {!mobile && (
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
              <HistoryView
                ref={historyReader}
                deviceId={device.id}
                workspaceId={workspace.id}
                repoId={repo.id}
                active={visible && ready && historyVisible}
                visible={visible && historyVisible && (ready || !enabled)}
                discovery={discovery}
                resource={activity}
                headOid={value?.head.oid}
                target={target}
                onTarget={selectTarget}
                selection={browsing.history}
                onBranch={(oid) => {
                  if (!disabled) {
                    setBranchStart(oid);
                  }
                }}
              />
            </div>
            <div className={branchesVisible ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
              <BranchesView
                ref={branchesReader}
                deviceId={device.id}
                workspaceId={workspace.id}
                repoId={repo.id}
                rootPath={repo.rootPath}
                workspaces={device.snapshot?.workspaces ?? []}
                onOpenWorkspace={onOpenWorkspace}
                active={visible && ready && branchesVisible}
                actions={actions}
                discovery={discovery}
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
                visible={visible && compareVisible}
                discovery={discovery}
                resource={activity}
                selection={browsing.comparison}
                target={target}
                onTarget={selectTarget}
              />
            </div>
          </section>
        </Panel>
      </Group>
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
