import type { CodeNavigationRequest } from "../files/code-navigation";
import { DeviceOfflineNotice } from "../devices/agent-release-notice";
import type { DeviceSessions, WorkspaceStatus } from "../devices/workspace-status";
import {
  useCallback,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { Device, Workspace as WorkspaceInfo } from "@kiteline/shared/protocol";
import {
  ArrowLeft,
  PanelBottom,
  PanelTop,
  PanelLeft,
  PanelRight,
  PanelsTopLeft,
  Files as FilesIcon,
  GitBranch,
  PanelRightClose,
  PanelRightOpen,
  Terminal,
} from "lucide-react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { IconButton } from "../components/icon-button";
import { ToolLayout } from "../components/tool-layout";
import { EdgePanel } from "../components/edge-panel";
import { deferredView } from "../components/deferred-view";
import { currentPath, navigateWorkspace, useRoute, type WorkspaceTarget } from "../lib/navigation";
import { useMobile } from "../lib/use-mobile";
import { TerminalArea, type TerminalSelection } from "../terminal/terminal-area";
import { ReviewDraft } from "./review-draft";
import { useComposeDrafts } from "../terminal/compose";
import { selectedReportIds, type useTerminalView } from "../terminal/use-terminal-view";
import type { useTerminalFocus } from "../terminal/use-terminal-focus";
import type { ReportTarget, RecordTerminalView } from "../terminal/reports";
import type { CliAttachTarget } from "../cli/cli-dialog";
import type { DraftStore } from "../files/drafts";
import { fileNavigationView } from "../files/navigation";
import { parentPath } from "../files/paths";
import { endFileNavigation } from "../files/file-search-state";
import type { FileAction } from "../files/operation-dialog";
import type { GitActions } from "../git/actions";
import { useRepos } from "../git/use-repos";
import { projectFileGitMarkers } from "../git/file-tree-status";
import { currentGroup, type TerminalLayout } from "../terminal/groups";
import type {
  ContentMode,
  TerminalPosition,
  WorkspacePresentation,
  WorkspaceRecord,
} from "./memory";
import type { ActiveDiff } from "./pages";
import { useWorkPages } from "./use-work-pages";
import { WorkPages } from "./work-pages";
import { DiffPageView } from "./diff-page";
import { RevisionPageView } from "./revision-page";
import type { FileSearchHandle } from "../files/file-search";
import { navigationQuery } from "../files/navigation-query";
import { inspectNavigation } from "../files/navigation-candidates";
import type { EditorState } from "@codemirror/state";

const Files = deferredView(async () => ({ default: (await import("../files/files")).Files }), {
  active: (props) => props.browsing || props.contentVisible || props.reviewing,
});

const GitTool = deferredView(async () => ({ default: (await import("../git/git")).GitTool }), {
  active: (props) => props.visible,
});

const terminalPositions: TerminalPosition[] = ["bottom", "right", "top", "left"];

const terminalPositionIcons = {
  bottom: PanelBottom,
  right: PanelRight,
  top: PanelTop,
  left: PanelLeft,
};

export function Workspace({
  device,
  workspace,
  memory,
  onLayout,
  onReportInput,
  onTerminalView,
  terminalView,
  focusMode,
  programStatuses,
  deviceSessions,
  onCliAttach,
  store,
  actions,
  onUpload,
  onOperation,
  onOpenWorkspace,
  reviewHost,
  controlsHost,
  toolsHost,
  navigationOpen,
  uploadDialogOpen,
  uploadMenu,
}: {
  device: Device;
  workspace: WorkspaceInfo;
  onReportInput(report: ReportTarget): void;
  onTerminalView: RecordTerminalView;
  terminalView: ReturnType<typeof useTerminalView>;
  focusMode: ReturnType<typeof useTerminalFocus>;
  programStatuses: ReadonlyMap<string, WorkspaceStatus>;
  deviceSessions?: DeviceSessions;
  onCliAttach(target: CliAttachTarget): void;
  store: DraftStore;
  actions: GitActions;
  onUpload(files: File[], folder: string): void;
  onOperation(action: FileAction, folder: string): void;
  onOpenWorkspace(target: WorkspaceTarget, origin: string): void;
  memory: WorkspaceRecord;
  onLayout(memory: WorkspaceRecord, layout: TerminalLayout): void;
  reviewHost: HTMLDivElement | null;
  controlsHost: HTMLDivElement | null;
  toolsHost: HTMLDivElement | null;
  navigationOpen: boolean;
  uploadDialogOpen: boolean;
  uploadMenu: ReactNode;
}): ReactNode {
  const { t } = useTranslation();
  const route = useRoute();
  const mobile = useMobile();
  const target = { deviceId: device.id, workspaceId: workspace.id };
  const path = currentPath();

  const [mobileTools, setMobileTools] = useState(
    () => !!(route.query.search || route.query.reveal),
  );

  const [presentation, setPresentation] = useState<WorkspacePresentation>(() => {
    const previous: WorkspaceRecord["presentation"] = history.state?.workspaceLayout;

    if (previous?.path === path) {
      return previous.state;
    }

    const saved = memory.presentation;

    if (saved?.path === path) {
      return saved.state;
    }

    let initialContent: "work" | "terminal" = "work";

    if (route.tool === "terminal") {
      initialContent = "terminal";
    }

    const rightTool = route.tool === "git" ? "git" : "files";

    return {
      mode: initialContent,
      mobileMode: initialContent,
      rightTool,
      position: saved?.state.position ?? "bottom",
      ratio: saved?.state.ratio ?? 60,
      rightToolsOpen: true,
      rightToolsWidth: saved?.state.rightToolsWidth,
    };
  });

  useLayoutEffect(() => {
    memory.presentation = { state: presentation, path };
  }, [memory, presentation, path]);

  useLayoutEffect(
    () => () => {
      endFileNavigation(memory);
    },
    [memory],
  );

  const saveLayout = useCallback(
    (layout: TerminalLayout) => onLayout(memory, layout),
    [memory, onLayout],
  );

  const [fileHeader, setFileHeader] = useState<HTMLDivElement | null>(null);
  const [fileSidebar, setFileSidebar] = useState<HTMLDivElement | null>(null);
  const rightToggle = useRef<HTMLButtonElement>(null);
  const workPages = useRef<HTMLElement>(null);
  const focusWorkPages = useRef(false);

  useLayoutEffect(() => {
    if (mobile || !focusWorkPages.current) {
      return;
    }

    focusWorkPages.current = false;
    workPages.current!.focus({ preventScroll: true });
  });

  const [diffView, setDiffView] = useState<"unified" | "split">("unified");
  const [activeDiff, setActiveDiff] = useState<ActiveDiff>();
  const composeDrafts = useComposeDrafts();
  const pages = useWorkPages(store, memory, device.id, workspace.id);

  const search = useRef<FileSearchHandle>(null);
  const revealRequest = useRef<string>(undefined);

  function lookupReviewedName(
    path: string,
    state: EditorState,
    initialGroup: CodeNavigationRequest["initialGroup"],
  ): void {
    const query = navigationQuery(state);

    if (!query) {
      return;
    }

    const context = inspectNavigation(state, query);
    const { line, column } = context.queryRange;

    search.current?.navigateName({
      initialGroup,
      context,
      origin: { path, line, column },
    });
  }

  function revealWorkPages(focusContent = false) {
    if (focusContent) {
      focusWorkPages.current = true;
    }

    setMobileTools(false);

    setPresentation((previous) => {
      let mode = previous.mode;

      if (!mobile && mode !== "work") {
        const active = memory.terminalLayout && currentGroup(memory.terminalLayout);

        mode = active || route.query.session ? "both" : "work";
      }

      return { ...previous, mobileMode: "work", mode };
    });
  }

  function showFileTools(): void {
    if (focusMode.active) {
      focusMode.exit();
    }

    setPresentation((previous) => ({
      ...previous,
      rightTool: "files",
      rightToolsOpen: true,
    }));

    setMobileTools(true);
  }

  function locateFile(path: string): void {
    // Switching the sidebar back to Git leaves the previous reveal URL intact.
    revealRequest.current = path;
    showFileTools();

    navigateWorkspace(
      target,
      "files",
      {
        folder: parentPath(path),
        reveal: path,
        file: undefined,
        draft: undefined,
        search: undefined,
      },
      fileNavigationView(memory),
    );
  }

  const previousRoute = useRef<typeof route>(undefined);
  const terminalSelection = useRef<TerminalSelection>({ mobile });
  const viewRequest = terminalView.request;
  const previousViewRequest = useRef(viewRequest);
  const previousMobile = useRef(mobile);

  const followRouteIntent = useEffectEvent(() => {
    const before = previousRoute.current;
    const searchRequested = route.query.search && route.query.search !== before?.query.search;
    const revealRequested = route.query.reveal && route.query.reveal !== before?.query.reveal;

    const fileSelectionChanged =
      route.tool === "files" &&
      (route.tool !== before?.tool ||
        route.query.file !== before?.query.file ||
        route.query.draft !== before?.query.draft);

    const terminalSelectionChanged =
      route.tool === "terminal" &&
      (route.tool !== before?.tool || route.query.session !== before?.query.session);

    const terminalActivationRequested =
      viewRequest !== undefined &&
      viewRequest !== previousViewRequest.current &&
      viewRequest.deviceId === device.id &&
      viewRequest.workspaceId === workspace.id;

    previousRoute.current = route;
    previousViewRequest.current = viewRequest;

    const previous: WorkspaceRecord["presentation"] = history.state?.workspaceLayout;

    if (!viewRequest && before !== route && previous?.path === path) {
      setMobileTools(false);
      setPresentation(previous.state);

      return true;
    }

    if (
      route.query.search !== before?.query.search ||
      route.query.reveal !== before?.query.reveal
    ) {
      setMobileTools(!!(route.query.search || route.query.reveal));
    }

    if (searchRequested || revealRequested) {
      setPresentation((previous) => ({
        ...previous,
        rightTool: "files",
        rightToolsOpen: true,
      }));

      return false;
    }

    if (fileSelectionChanged) {
      // Opening a source file leaves the selected right tool unchanged.
      if (route.query.file || route.query.draft) {
        revealWorkPages();

        return true;
      }

      return false;
    }

    if (before?.tool === "terminal" && route.tool === "git" && route.query.review) {
      revealWorkPages();

      return true;
    }

    if (terminalSelectionChanged || terminalActivationRequested) {
      setMobileTools(false);

      setPresentation((previous) => {
        let mode = previous.mode;

        if (!mobile && mode === "work") {
          mode = "both";
        }

        return { ...previous, mobileMode: "terminal", mode };
      });

      return true;
    }

    return false;
  });

  const handoffAtBreakpoint = useEffectEvent(
    ({ contentSelected }: { contentSelected: boolean }) => {
      previousMobile.current = mobile;
      if (!mobile && focusMode.active && presentation.mobileMode === "work") {
        focusMode.exit();
      }

      setPresentation((previous) => {
        if (mobile) {
          if (contentSelected) {
            return previous;
          }

          let mobileMode = previous.mobileMode;

          if (focusMode.active || previous.mode === "terminal") {
            mobileMode = "terminal";
          } else if (previous.mode === "work") {
            mobileMode = "work";
          }

          return { ...previous, mobileMode };
        }

        let mode = previous.mode;

        if (mode !== "both" && mode !== previous.mobileMode) {
          mode = "both";
        }

        return { ...previous, mode };
      });
    },
  );

  useLayoutEffect(() => {
    let contentSelected = false;

    // A width change alone must not replay the last route intent.
    if (previousRoute.current !== route || previousViewRequest.current !== viewRequest) {
      contentSelected = followRouteIntent();
    }

    // The functional handoff consumes any route update queued above.
    if (previousMobile.current !== mobile) {
      handoffAtBreakpoint({ contentSelected });
    }
  }, [route, viewRequest, mobile]);

  let visibleMode = presentation.mode;

  if (mobile) {
    visibleMode = presentation.mobileMode;
  } else if (focusMode.active) {
    visibleMode = "terminal";
  }

  const terminalVisible = visibleMode !== "work";

  const workPagesVisible = visibleMode !== "terminal";

  const reviewing: boolean =
    workPagesVisible && !!pages.activePage && pages.activePage.kind !== "file";

  const rightToolsVisible =
    !focusMode.active && !navigationOpen && (mobile ? mobileTools : presentation.rightToolsOpen);

  const repositories = useRepos(
    device.id,
    workspace.id,
    device.status === "online",
    {
      files: rightToolsVisible && presentation.rightTool === "files" && !route.query.search,
      git: rightToolsVisible && presentation.rightTool === "git",
      diff: reviewing,
    },
    route.query.repo,
    (repoId) => actions.get({ deviceId: device.id, workspaceId: workspace.id, repoId }),
    memory,
  );

  const selectedRepoId = route.query.repo ?? repositories.defaultRepoId;
  const markerRepo = repositories.repos.find((repo) => repo.id === selectedRepoId);

  const gitMarkers =
    markerRepo && repositories.markerStatus
      ? projectFileGitMarkers({
          repo: markerRepo,
          status: repositories.markerStatus,
          repositories: repositories.repos,
        })
      : undefined;

  useLayoutEffect(() => {
    document.documentElement.toggleAttribute(
      "data-terminal-active",
      terminalVisible && !(mobile && (navigationOpen || mobileTools)),
    );

    return () => document.documentElement.removeAttribute("data-terminal-active");
  }, [terminalVisible, mobile, navigationOpen, mobileTools]);

  function selectContent(next: "work" | "terminal") {
    if (focusMode.active) {
      focusMode.exit();
    }

    setPresentation((previous) => {
      if (mobile) {
        return { ...previous, mobileMode: next };
      }

      return { ...previous, mode: next };
    });

    if (next === "work") {
      if (pages.activePage) {
        pages.select(pages.activePage, fileNavigationView(memory));
      } else {
        navigateWorkspace(target, "files", {}, fileNavigationView(memory));
      }
    } else {
      navigateWorkspace(target, "terminal", {}, fileNavigationView(memory));
      requestTerminalView();
    }
  }

  function requestTerminalView(): void {
    // Back can restore a file URL that omits the phone's selected session.
    const reportSessionId = route.query.session ?? terminalSelection.current.sessionId;

    terminalView.requestView({
      ...target,
      sessionId: route.query.session,
      reportIds: selectedReportIds({ ...target, sessionId: reportSessionId }, deviceSessions),
    });
  }

  function selectDesktopMode(next: ContentMode) {
    if (next !== "both") {
      selectContent(next);

      return;
    }

    if (focusMode.active) {
      focusMode.exit();
    }

    setPresentation((previous) => ({ ...previous, mode: "both" }));
    requestTerminalView();
  }

  const vertical = presentation.position === "top" || presentation.position === "bottom";
  const terminalFirst = presentation.position === "top" || presentation.position === "left";
  let nextMode: ContentMode;
  let ModeIcon: typeof FilesIcon;

  if (visibleMode === "work") {
    nextMode = "both";
    ModeIcon = FilesIcon;
  } else if (visibleMode === "both") {
    nextMode = "terminal";
    ModeIcon = PanelsTopLeft;
  } else {
    nextMode = "work";
    ModeIcon = Terminal;
  }

  const nextPosition =
    terminalPositions[
      (terminalPositions.indexOf(presentation.position) + 1) % terminalPositions.length
    ]!;

  const PositionIcon = terminalPositionIcons[presentation.position];

  function modeLabel(mode: ContentMode): string {
    return t(($) => {
      if (mode === "work") {
        return $.shell.workPages;
      }

      return mode === "both" ? $.shell.cooperate : $.common.terminal;
    });
  }

  function positionLabel(position: TerminalPosition): string {
    return t(($) => {
      if (position === "top") {
        return $.shell.terminalTop;
      }

      if (position === "right") {
        return $.shell.terminalRight;
      }

      return position === "bottom" ? $.shell.terminalBottom : $.shell.terminalLeft;
    });
  }

  const uploadInTools: boolean = mobile && rightToolsVisible;

  const controls = (
    <>
      {!navigationOpen && !uploadInTools && uploadMenu}
      {mobile ? (
        <IconButton
          label={
            presentation.mobileMode === "work"
              ? t(($) => $.shell.switchToTerminal)
              : t(($) => $.shell.switchToWorkPages)
          }
          onClick={() => selectContent(presentation.mobileMode === "work" ? "terminal" : "work")}
        >
          {presentation.mobileMode === "work" ? <Terminal /> : <FilesIcon />}
        </IconButton>
      ) : (
        <>
          {visibleMode === "both" && (
            <IconButton
              label={t(($) => $.shell.terminalPosition, {
                current: positionLabel(presentation.position),
                next: positionLabel(nextPosition),
              })}
              onClick={() =>
                setPresentation((previous) => ({ ...previous, position: nextPosition }))
              }
            >
              <PositionIcon />
            </IconButton>
          )}
          <IconButton
            label={t(($) => $.shell.workspaceMode, {
              current: modeLabel(visibleMode),
              next: modeLabel(nextMode),
            })}
            onClick={() => selectDesktopMode(nextMode)}
          >
            <ModeIcon />
          </IconButton>
        </>
      )}
      <IconButton
        ref={rightToggle}
        label={t(($) => (rightToolsVisible ? $.shell.collapseTools : $.shell.expandTools))}
        aria-expanded={rightToolsVisible}
        aria-controls="workspace-tools"
        onClick={() => {
          if (focusMode.active) {
            focusMode.exit();
          }

          if (mobile) {
            setMobileTools(true);
          } else {
            setPresentation((previous) => ({ ...previous, rightToolsOpen: !rightToolsVisible }));
          }
        }}
      >
        {rightToolsVisible ? <PanelRightClose /> : <PanelRightOpen />}
      </IconButton>
    </>
  );

  const workPanel = (
    <Panel
      key="work"
      id="work"
      defaultSize={`${presentation.ratio}%`}
      minSize="20%"
      className="work-page-panel flex min-h-0 min-w-0 flex-col"
    >
      <section
        ref={workPages}
        className="flex min-h-0 min-w-0 flex-1 flex-col outline-none"
        tabIndex={-1}
        aria-label={t(($) => $.shell.workPages)}
      >
        <WorkPages pages={pages} hidden={focusMode.active} />
        {!terminalVisible && <DeviceOfflineNotice device={device} />}
        <Files
          search={search}
          reviewing={reviewing}
          memory={memory}
          device={device}
          workspace={workspace}
          store={store}
          page={pages.activePage?.kind === "file" ? pages.activePage : undefined}
          focusMode={focusMode}
          browsing={rightToolsVisible && presentation.rightTool === "files"}
          gitMarkers={gitMarkers}
          contentVisible={workPagesVisible && pages.activePage?.kind === "file"}
          onOpenContent={revealWorkPages}
          onOpenSearch={showFileTools}
          revealRequest={revealRequest}
          onResolvePath={pages.resolvePath}
          onUpload={onUpload}
          onOperation={onOperation}
        />
        {pages.activePage?.kind === "diff" && (
          <DiffPageView
            key={pages.activePage.id}
            store={store}
            page={pages.activePage}
            device={device}
            workspaceId={workspace.id}
            repositories={repositories}
            onOpenContent={revealWorkPages}
            onLookup={lookupReviewedName}
            onDiff={pages.openDiff}
            onReplace={pages.replaceReview}
            onRevision={pages.openRevision}
            onActiveDiff={setActiveDiff}
            view={diffView}
            onView={setDiffView}
            displayed={workPagesVisible}
          />
        )}
        {pages.activePage?.kind === "revision" && (
          <RevisionPageView
            key={pages.activePage.id}
            page={pages.activePage}
            workspaceId={workspace.id}
            deviceId={device.id}
            repositories={repositories}
            active={workPagesVisible && device.status === "online"}
            onLookup={lookupReviewedName}
          />
        )}
        {!pages.activePage && (
          <div className="flex min-h-0 flex-1 items-center justify-center p-4 text-sm text-muted-foreground">
            {t(($) => $.shell.openWorkPage)}
          </div>
        )}
      </section>
    </Panel>
  );

  const terminalPanel = (
    <Panel
      key="terminal"
      id="terminal"
      defaultSize={`${100 - presentation.ratio}%`}
      minSize="20%"
      className="terminal-panel flex min-h-0 min-w-0 flex-col"
    >
      <TerminalArea
        deviceSessions={deviceSessions}
        memory={memory}
        {...{
          device,
          workspace,
          onReportInput,
          onTerminalView,
          terminalSelection,
          terminalView,
          focusMode,
          onCliAttach,
        }}
        initialLayout={memory.terminalLayout}
        onLayout={saveLayout}
        onSelectTerminal={() => {
          setMobileTools(false);
          setPresentation((previous) => ({ ...previous, mobileMode: "terminal" }));
        }}
        visible={terminalVisible}
        uploadDialogOpen={uploadDialogOpen}
      />
    </Panel>
  );

  const divider = (
    <Separator
      key="divider"
      className="split-divider"
      aria-label={t(($) => $.shell.resizeWorkPages)}
    />
  );

  return (
    <>
      {reviewHost &&
        controlsHost &&
        !reviewing &&
        createPortal(
          <ReviewDraft draft={composeDrafts.review(target)} titleControls={controlsHost} />,
          reviewHost,
        )}
      {controlsHost && createPortal(controls, controlsHost)}
      <ToolLayout header={fileHeader} sidebar={fileSidebar}>
        <Group
          className="workspace-panes min-h-0 min-w-0 flex-1"
          data-mode={visibleMode}
          orientation={vertical ? "vertical" : "horizontal"}
          // Keep hidden panels from retaining a resize hit region at the edge.
          disabled={visibleMode !== "both"}
          onLayoutChanged={(sizes, meta) => {
            if (meta.isUserInteraction) {
              setPresentation((previous) => ({ ...previous, ratio: sizes.work! }));
            }
          }}
        >
          {terminalFirst
            ? [terminalPanel, divider, workPanel]
            : [workPanel, divider, terminalPanel]}
        </Group>
      </ToolLayout>
      {toolsHost &&
        createPortal(
          <EdgePanel
            desktopWidth={presentation.rightToolsWidth}
            onDesktopWidthChange={(rightToolsWidth) =>
              setPresentation((previous) => ({ ...previous, rightToolsWidth }))
            }
            id="workspace-tools"
            side="right"
            mobile={mobile}
            open={rightToolsVisible}
            onClose={() => setMobileTools(false)}
            returnFocus={() => {
              if (!focusWorkPages.current) {
                return rightToggle.current;
              }

              focusWorkPages.current = false;

              return workPages.current;
            }}
            label={t(($) => $.shell.workspaceTools)}
            className="workbench-tools flex min-h-0 shrink-0 flex-col border-l border-border bg-muted"
          >
            <div className="workspace-tool-tabs flex h-11 shrink-0 items-center border-b border-border">
              <div
                className="flex flex-1 items-center gap-1 px-2"
                role="tablist"
                aria-label={t(($) => $.shell.tools)}
              >
                {mobile && (
                  <IconButton
                    label={t(($) => $.shell.returnToContent)}
                    onClick={() => setMobileTools(false)}
                  >
                    <ArrowLeft />
                  </IconButton>
                )}
                {(["files", "git"] as const).map((rightTool) => (
                  <button
                    key={rightTool}
                    role="tab"
                    aria-selected={presentation.rightTool === rightTool}
                    className={`flex h-11 items-center gap-2 rounded px-3 text-sm ${presentation.rightTool === rightTool ? "bg-primary-soft text-primary" : "hover:bg-background"}`}
                    onClick={() => setPresentation((previous) => ({ ...previous, rightTool }))}
                  >
                    {rightTool === "files" ? <FilesIcon size={15} /> : <GitBranch size={15} />}
                    {t(($) => $.common[rightTool])}
                  </button>
                ))}
              </div>
              {uploadInTools && uploadMenu}
            </div>
            <div
              ref={setFileHeader}
              className={presentation.rightTool === "files" ? "flex shrink-0 flex-col" : "hidden"}
            />
            <div
              ref={setFileSidebar}
              className={
                presentation.rightTool === "files" ? "flex min-h-0 flex-1 flex-col" : "hidden"
              }
            />
            <GitTool
              memory={memory}
              device={device}
              workspace={workspace}
              store={store}
              actions={actions}
              saved={memory.browsing}
              repositories={repositories}
              programStatuses={programStatuses}
              onOpenWorkspace={onOpenWorkspace}
              selected={presentation.rightTool === "git"}
              onLocate={locateFile}
              visible={rightToolsVisible && presentation.rightTool === "git"}
              activeDiff={
                pages.activePage?.kind === "diff" && pages.activePage.target === activeDiff?.target
                  ? activeDiff
                  : undefined
              }
              onTerminal={() => {
                setMobileTools(false);
                selectContent("terminal");
              }}
              onOpenContent={revealWorkPages}
              onDiff={(repo, diff, options) => {
                pages.openDiff(repo, diff, options);
                revealWorkPages(options?.focusContent);
              }}
            />
          </EdgePanel>,
          toolsHost,
        )}
    </>
  );
}
