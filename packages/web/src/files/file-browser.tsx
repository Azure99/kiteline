import { useDeviceDisplayStates } from "../devices/use-device-connection-status";
import { droppedFiles, hasFiles } from "./input";
import type { WorkspaceRecord } from "../workspace/memory";
import { useTranslation } from "react-i18next";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
  type ReactElement,
} from "react";
import {
  ArrowUp,
  FilePlus2,
  FolderPlus,
  ListChecks,
  MoreHorizontal,
  RefreshCw,
  Copy,
  FolderInput,
  Trash2,
  Upload,
  Download,
  Search,
} from "lucide-react";
import type { Device, Entry, FileListing, Workspace } from "@kiteline/shared/protocol";
import { IconButton } from "../components/icon-button";
import { ErrorNotice } from "../components/error-notice";
import { ApiError, rpc } from "../lib/api";
import { ToolHeader, ToolSidebar } from "../components/tool-layout";
import { Button } from "../components/ui/button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../components/ui/menu";
import { useCanHover } from "../lib/use-can-hover";
import { useListSelection, SelectionBar } from "../components/list-selection";
import { useMobile } from "../lib/use-mobile";
import {
  currentRoute,
  isWorkspaceRoute,
  updateWorkspaceQuery,
  useRoute,
  type WorkspaceQuery,
  type WorkspaceTarget,
  type NavigationOptions,
} from "../lib/navigation";
import { FileExplorer, explorerRows, type FileExplorerActions } from "./explorer";
import { FileDetails } from "./file-details";
import { FileNameDialog, type NameAction } from "./name-dialog";
import { isWithin, movedPath, parentPath } from "./paths";
import { useFileBrowser } from "./use-browser";
import {
  canDownloadEntry,
  reconcileFileSelection,
  topLevelSelection,
  type SelectedEntry,
} from "./selection";
import type { DraftStore } from "./drafts";
import { renameFile } from "./actions";
import { fileNavigationView, showDraft } from "./navigation";
import type { FileAction } from "./operation-dialog";
import type { TextLocation } from "./text-editor";
import { downloadFile } from "./content";
import { FileSearch, type FileSearchHandle } from "./file-search";
import { useWorkspaceChanges } from "../lib/use-workspace-refresh";
import { useRead } from "../lib/use-read";
import { deviceFilesResource } from "./read-resource";
import type { FileGitMarkers } from "../git/file-tree-status";

type OpenFileRequest = { path: string; focusContent?: boolean } & (
  | { kind: "file"; position?: TextLocation; keepSearch?: boolean }
  | { kind: "lookup"; draftId?: string; lookup: { sessionId: string; entryKey: string } }
);

const downloadSpacingMs = 250;

export function FileBrowser({
  memory,
  device,
  workspace,
  browsing,
  contentVisible,
  currentFile,
  revealRequest,
  onOpenContent,
  searchActionRef,
  navigationHost,
  onShowNavigationResults,
  onOpenFile,
  store,
  onUpload,
  onOperation,
  children,
  gitMarkers,
}: {
  memory: WorkspaceRecord;
  device: Device;
  workspace: Workspace;
  browsing: boolean;
  contentVisible: boolean;
  currentFile?: string;
  revealRequest: RefObject<string | undefined>;
  onOpenContent(): void;
  searchActionRef: RefObject<FileSearchHandle | null>;
  navigationHost: HTMLElement | null;
  onShowNavigationResults(): void;
  onOpenFile(request: OpenFileRequest): void;
  store: DraftStore;
  onUpload(files: File[], folder: string): void;
  onOperation(action: FileAction, folder: string): void;
  children: ReactNode;
  gitMarkers?: FileGitMarkers;
}): ReactElement {
  const displayState = useDeviceDisplayStates();
  const deviceState = displayState(device);
  const { t } = useTranslation();
  const hover = useCanHover();

  const route = useRoute();
  const target: WorkspaceTarget = { deviceId: device.id, workspaceId: workspace.id };
  const searching = route.query.search === true;
  const directoryVisible = browsing && !searching;
  const mobile = useMobile();
  const folder = route.query.folder ?? ".";
  const reveal = route.query.reveal;
  const rootTree = !mobile && !reveal;
  const [expanded, setExpanded] = useState(new Set(["."]));

  // A paged refresh can move selected entries outside the currently loaded window.
  const [{ selected, removed }, setSelection] = useState({
    selected: new Map<string, SelectedEntry>(),
    removed: 0,
  });

  const [touchMode, setTouchMode] = useState(false);
  const selecting = !hover && (touchMode || selected.size > 1);
  const [action, setAction] = useState<NameAction>();
  const [details, setDetails] = useState<Entry>();
  const [directoryDrop, setDirectoryDrop] = useState(false);
  const [notice, setNotice] = useState<"renamed" | "created">();
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadFolder = useRef(folder);
  const list = useRef<HTMLElement>(null);
  const previousFolder = useRef(folder);
  const enabled = deviceState.operable;
  const directoryActive = directoryVisible && enabled;

  function folderLabel(path: string): string {
    return path === "." ? workspace.name : path;
  }

  const onListed = useCallback((listing: FileListing) => {
    setSelection((state) => {
      const next = reconcileFileSelection(state.selected, listing);

      if (next === state.selected) {
        return state;
      }

      const before = topLevelSelection([...state.selected.values()]);
      const lost = before.filter((item) => !next.has(item.path));

      return {
        selected: next,
        removed: state.removed + (before.length > 1 ? lost.length : 0),
      };
    });
  }, []);

  function replaceResolvedPaths(
    previous: WorkspaceQuery,
    resolved: { folder: string; reveal: string | undefined },
  ): void {
    // The directory listing and the file inspection can resolve spelling in either order.
    if (revealRequest.current === previous.reveal) {
      revealRequest.current = resolved.reveal;
    }

    updateWorkspaceQuery(target, resolved, { replace: true });
  }

  function resolveListedFolder(requested: string, actual: string): void {
    const current: ReturnType<typeof currentRoute> = currentRoute();

    if (
      current.tool !== "files" ||
      !isWorkspaceRoute(current, target) ||
      current.query.folder !== requested
    ) {
      return;
    }

    const revealedPath: string | undefined = current.query.reveal;

    setExpanded((old) => new Set([...old].map((path) => movedPath(path, requested, actual))));

    replaceResolvedPaths(current.query, {
      folder: actual,
      reveal: revealedPath && movedPath(revealedPath, requested, actual),
    });
  }

  const { pages, load, forget, source } = useFileBrowser(
    device.id,
    workspace.id,
    onListed,
    resolveListedFolder,
  );

  const explorerPath = rootTree ? "." : folder;

  const { directories: shownPaths, items } = useMemo(
    () => explorerRows(explorerPath, pages, expanded, mobile),
    [explorerPath, pages, expanded, mobile],
  );

  useLayoutEffect(
    () => source.setActive(directoryActive, shownPaths),
    [source, directoryActive, shownPaths],
  );

  const directoryUnavailable = deviceState.status !== "online" && !pages[explorerPath]?.listing;

  const inspectPath: boolean = device.environment?.os === "macos";

  const {
    error: revealError,
    valid: inspected,
    busy: inspecting,
  } = useRead({
    enabled: directoryActive && !!reveal && inspectPath,
    resource: deviceFilesResource(device.id),
    dependencies: [device.id, workspace.id, reveal],
    read: ({ signal }) =>
      reveal
        ? rpc(device.id, "files.inspect", { workspaceId: workspace.id, path: reveal }, signal)
        : Promise.resolve(undefined),
    receive: (result) => {
      const actual: Entry["path"] | undefined = result?.entry.path;

      if (!actual || !reveal || actual === reveal) {
        return;
      }

      const current: ReturnType<typeof currentRoute> = currentRoute();

      if (current.tool !== "files" || !isWorkspaceRoute(current, target)) {
        return;
      }

      if (current.query.reveal !== reveal || (current.query.folder ?? ".") !== parentPath(reveal)) {
        return;
      }

      replaceResolvedPaths(current.query, { reveal: actual, folder: parentPath(actual) });
    },
  });

  const missing: boolean = revealError instanceof ApiError && revealError.code === "not_found";
  const pathChecked: boolean = !inspectPath || inspected || (!inspecting && missing);

  function listedRow(path: string): HTMLElement | undefined {
    return Array.from(list.current?.querySelectorAll<HTMLElement>("[data-entry-path]") ?? []).find(
      (element) => element.dataset.entryPath === path,
    );
  }

  useLayoutEffect(() => {
    const previous: string = previousFolder.current;
    const folderChanged: boolean = previous !== folder;
    const requested: string | undefined = revealRequest.current;

    if (mobile && folderChanged) {
      clearSelection();
    }

    if (requested && reveal === requested && folder === parentPath(requested)) {
      // A Git request can also take us to the parent of the last phone directory.
      previousFolder.current = folder;
      const row: HTMLElement | undefined = directoryVisible ? listedRow(requested) : undefined;

      if (row || (pathChecked && source.isMissingFromListing(requested))) {
        row?.scrollIntoView({ block: "nearest" });
        revealRequest.current = undefined;
      }

      return;
    }

    revealRequest.current = undefined;

    if (!folderChanged) {
      return;
    }

    const returning = mobile && parentPath(previous) === folder;
    const page = pages[folder];

    if (returning && (!page || page.busy)) {
      return;
    }

    previousFolder.current = folder;

    if (returning) {
      listedRow(previous)?.scrollIntoView({ block: "center" });
    }
  }, [folder, mobile, pages, reveal, revealRequest, directoryVisible, pathChecked, source]);

  useWorkspaceChanges({
    deviceId: device.id,
    workspaceId: workspace.id,
    path: folder,
    active: directoryActive,
    handle: source,
  });

  useEffect(() => {
    const written = (event: WindowEventMap["kiteline:file-written"]) => {
      const target = event.detail;

      if (
        target.deviceId === device.id &&
        target.workspaceId === workspace.id &&
        shownPaths.includes(parentPath(target.path))
      ) {
        source.queueRefresh();
      }
    };

    window.addEventListener("kiteline:file-written", written);

    return () => {
      window.removeEventListener("kiteline:file-written", written);
    };
  }, [device.id, workspace.id, source, shownPaths]);

  function updateQuery(query: WorkspaceQuery, options: NavigationOptions = {}) {
    updateWorkspaceQuery(target, query, { ...fileNavigationView(memory), ...options });
  }

  function enter(path: string): void {
    updateQuery({
      folder: path,
    });

    const next = new Set(expanded);

    if (next.has(path) && !mobile && path !== ".") {
      next.delete(path);
    } else {
      next.add(path);
    }

    setExpanded(next);
    const nextRoot = rootTree ? "." : path;

    if (explorerRows(nextRoot, pages, next, mobile).directories.includes(path)) {
      void load(path, "refresh");
    }
  }

  function chooseUpload(path: string) {
    uploadFolder.current = path;
    fileInput.current?.click();
  }

  function open(entry: Entry, focusContent = false) {
    setNotice(undefined);
    onOpenFile({ kind: "file", path: entry.path!, focusContent });
  }

  async function download(entries: SelectedEntry[]): Promise<void> {
    // Blink drops excess downloads in its per-frame burst window.
    for (const [index, entry] of entries.entries()) {
      if (index) {
        await new Promise((resolve) => setTimeout(resolve, downloadSpacingMs));
      }

      downloadFile({ deviceId: device.id, workspaceId: workspace.id, path: entry.path });
    }
  }

  function moveViewPaths(moves: { from: string; to: string }[]): void {
    if (!moves.length) {
      return;
    }

    const nextPath = (path: string) =>
      moves.reduce((next, move) => movedPath(next, move.from, move.to), path);

    for (const { from } of moves) {
      forget(from);
    }

    const query = currentRoute().query;

    updateQuery(
      {
        folder: nextPath(query.folder ?? "."),
        file: query.file ? nextPath(query.file) : undefined,
        reveal: query.reveal ? nextPath(query.reveal) : undefined,
      },
      { replace: true },
    );

    const next = new Set([...expanded].map(nextPath));

    setExpanded(next);
  }

  const operated = useEffectEvent((event: WindowEventMap["kiteline:files-operated"]) => {
    const { deviceId, workspaceId, kind, items } = event.detail;
    const route = currentRoute();

    if (
      deviceId !== device.id ||
      workspaceId !== workspace.id ||
      !isWorkspaceRoute(route, target)
    ) {
      return;
    }

    const completed = items.filter((item) => item.outcome === "succeeded");

    if (kind === "move") {
      moveViewPaths(completed.map((item) => ({ from: item.path, to: item.targetPath! })));
    }

    if (kind === "delete") {
      let folder = route.query.folder ?? ".";

      for (const item of completed) {
        forget(item.path);
        if (isWithin(folder, item.path)) {
          folder = parentPath(item.path);
        }
      }

      updateQuery({ folder }, { replace: true });
    }

    clearSelection();
  });

  useEffect(() => {
    window.addEventListener("kiteline:files-operated", operated);

    return () => window.removeEventListener("kiteline:files-operated", operated);
  }, []);

  const selectedEntries = topLevelSelection([...selected.values()]);
  const showSelection = selecting || selected.size > 1 || removed > 0;

  const canDownload = selectedEntries.every(canDownloadEntry);

  const savingWithin = (path: string) => store.savingWithin(device.id, workspace.id, path);
  const saving = selectedEntries.some((item) => savingWithin(item.path));

  function clearSelection(): void {
    setSelection({ selected: new Map(), removed: 0 });
    setTouchMode(false);
  }

  function select(entries: SelectedEntry[]): void {
    setSelection({ selected: new Map(entries.map((item) => [item.path, item])), removed: 0 });
  }

  const selection = useListSelection({
    items,
    selected: [...selected.values()],
    actionTargets: selectedEntries,
    selecting,
    onSelect: select,
    onCancel: clearSelection,
  });

  const explorerActions: FileExplorerActions = {
    savingWithin,
    openFolder: enter,
    openFile: open,
    selection,
    startSelection(entry) {
      select([entry]);
      setTouchMode(true);
    },
    rename: (entry) => setAction({ kind: "rename", entry }),
    upload: chooseUpload,
    newDirectory: (parent) => setAction({ kind: "directory", parent }),
    operate: (kind, entries) => onOperation({ kind, entries }, folder),
    download,
    loadMore: (path) => void load(path, "append"),
    details: setDetails,
  };

  return (
    <div
      className={contentVisible ? "flex min-h-0 flex-1 flex-col" : "hidden"}
      onDragOverCapture={(event) => {
        if (!hasFiles(event.dataTransfer)) {
          return;
        }

        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = enabled ? "copy" : "none";
      }}
      onDropCapture={(event) => {
        if (!hasFiles(event.dataTransfer)) {
          return;
        }

        event.preventDefault();
        event.stopPropagation();
        if (!enabled) {
          return;
        }

        const dropped = droppedFiles(event.dataTransfer);

        if (dropped.kind === "text") {
          return;
        }

        setDirectoryDrop(dropped.kind === "directory");
        if (dropped.kind === "files" && dropped.files.length) {
          onUpload(dropped.files, folder);
        }
      }}
    >
      <ToolSidebar visible={searching}>
        <FileSearch
          memory={memory}
          actionRef={searchActionRef}
          navigationHost={navigationHost}
          store={store}
          onShowCandidates={onShowNavigationResults}
          deviceId={device.id}
          workspaceId={workspace.id}
          workspaceName={workspace.name}
          active={browsing && searching}
          disabled={!enabled}
          onBack={() => updateQuery({ search: undefined })}
          onOpen={(request) => {
            const { entry, focusContent } = request;
            const { match } = entry;

            if (request.kind === "lookup") {
              onOpenFile({
                kind: "lookup",
                path: match.path,
                draftId: entry.draftId,
                lookup: request.lookup,
                focusContent,
              });
            } else {
              onOpenFile({
                kind: "file",
                path: match.path,
                position: match.line
                  ? {
                      line: match.line,
                      range: match.ranges?.[0],
                      query: request.query,
                      wholeWord: request.wholeWord,
                      byteColumn: match.byteColumn,
                    }
                  : undefined,
                keepSearch: true,
                focusContent,
              });
            }
          }}
        />
      </ToolSidebar>
      <ToolHeader>
        <div
          className={
            searching || showSelection
              ? "hidden"
              : "list-toolbar hide-on-keyboard flex items-center gap-1 border-b border-border px-1"
          }
        >
          <IconButton
            label={t(($) => $.files.parentDirectory)}
            disabled={folder === "."}
            onClick={() => enter(parentPath(folder))}
          >
            <ArrowUp />
          </IconButton>
          <span
            className="min-w-0 flex-1 truncate text-xs"
            title={pages[folder]?.listing?.resolvedPath}
          >
            {folderLabel(folder)}
          </span>
          <IconButton
            label={t(($) => $.files.searchFiles)}
            disabled={!enabled}
            onClick={() => {
              searchActionRef.current?.showSearch();
              updateQuery({ search: true });
            }}
          >
            <Search />
          </IconButton>
          <IconButton
            label={t(($) => $.files.newFile)}
            disabled={!enabled}
            onClick={() => {
              onOpenContent();

              showDraft(
                store.open({
                  ...target,
                  path: "",
                  folder,
                  deviceName: device.name,
                  workspaceName: workspace.name,
                }),
              );
            }}
          >
            <FilePlus2 />
          </IconButton>
          <input
            ref={fileInput}
            type="file"
            multiple
            className="hidden"
            aria-label={t(($) => $.files.uploadPicker)}
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);

              if (files.length) {
                onUpload(files, uploadFolder.current);
              }

              event.target.value = "";
            }}
          />
          <Menu>
            <MenuTrigger
              render={
                <Button variant="ghost" size="icon" aria-label={t(($) => $.files.moreActions)} />
              }
            >
              <MoreHorizontal />
            </MenuTrigger>
            <MenuContent>
              <MenuItem disabled={!enabled} onClick={() => chooseUpload(folder)}>
                <Upload />
                {t(($) => $.files.uploadFiles)}
              </MenuItem>
              <MenuItem
                disabled={!enabled}
                onClick={() => setAction({ kind: "directory", parent: folder })}
              >
                <FolderPlus />
                {t(($) => $.files.newDirectory)}
              </MenuItem>
              {!hover && (
                <MenuItem
                  onClick={() => {
                    select([]);
                    setTouchMode(true);
                  }}
                >
                  <ListChecks />
                  {t(($) => $.common.multiSelect)}
                </MenuItem>
              )}
              <MenuItem disabled={!enabled} onClick={source.refresh}>
                <RefreshCw />
                {t(($) => $.common.refresh)}
              </MenuItem>
            </MenuContent>
          </Menu>
        </div>
        {!searching && reveal && (
          <p className="border-b border-border px-3 py-2 text-xs whitespace-pre-wrap break-all">
            {t(($) => $.files.directoryFile, { path: reveal })}
          </p>
        )}
        {!searching && showSelection && (
          <SelectionBar count={selectedEntries.length} removed={removed} onCancel={clearSelection}>
            {selectedEntries.length > 0 && (
              <>
                <IconButton
                  label={
                    canDownload
                      ? t(($) => $.files.downloadSelected)
                      : t(($) => $.common.downloadUnsupported)
                  }
                  disabled={!enabled || !canDownload}
                  focusableWhenDisabled
                  onClick={() => void download(selectedEntries)}
                >
                  <Download />
                </IconButton>
                <IconButton
                  label={t(($) => $.files.copySelected)}
                  disabled={!enabled || selectedEntries.some((entry) => entry.kind === "other")}
                  onClick={() => explorerActions.operate("copy", selectedEntries)}
                >
                  <Copy />
                </IconButton>
                <IconButton
                  label={t(($) => $.files.moveSelected)}
                  disabled={!enabled || saving}
                  onClick={() => explorerActions.operate("move", selectedEntries)}
                >
                  <FolderInput />
                </IconButton>
                <IconButton
                  label={t(($) => $.common.delete)}
                  disabled={!enabled || saving}
                  onClick={() => explorerActions.operate("delete", selectedEntries)}
                >
                  <Trash2 />
                </IconButton>
              </>
            )}
          </SelectionBar>
        )}
        {!searching && notice && (
          <p
            role="status"
            className="border-b border-border px-3 py-1 text-xs text-muted-foreground"
          >
            {t(($) => $.files[notice])}
          </p>
        )}
        {directoryDrop && (
          <p role="alert" className="px-3 py-2 text-sm text-destructive">
            {t(($) => $.files.directoryDropUnsupported)}
          </p>
        )}
        {!!revealError && (
          <div role="alert" className="break-words px-3 py-2 text-sm text-destructive">
            <ErrorNotice error={revealError} />
          </div>
        )}
      </ToolHeader>
      <div className="flex min-h-0 flex-1">
        <ToolSidebar visible={!searching}>
          {!directoryUnavailable && (
            <div className="scroll-area max-h-[50%] shrink-0 overflow-auto empty:hidden">
              {shownPaths.map((path: string): ReactElement | null => {
                const error: unknown = pages[path]?.error;

                if (!error) {
                  return null;
                }

                return (
                  <div
                    key={path}
                    role="alert"
                    className="break-words border-b border-border px-3 py-2 text-xs text-destructive"
                  >
                    <p className="break-all text-muted-foreground">{folderLabel(path)}</p>
                    <ErrorNotice error={error} />
                  </div>
                );
              })}
            </div>
          )}
          <aside
            ref={list}
            data-select-list
            key={mobile ? folder : undefined}
            className="scroll-area min-h-0 w-full flex-1 overflow-auto bg-muted"
            aria-label={t(($) => $.files.list)}
          >
            {directoryUnavailable ? (
              <p role="status" className="px-3 py-2 text-sm text-muted-foreground">
                {t(($) => $.common[deviceState.text])}
              </p>
            ) : (
              <FileExplorer
                path={explorerPath}
                rootPath={workspace.path}
                gitMarkers={gitMarkers}
                active={directoryActive}
                selectedCount={selectedEntries.length}
                {...{ pages, expanded, selected, mobile, selecting, hover }}
                currentFile={currentFile}
                reveal={reveal}
                disabled={!enabled}
                actions={explorerActions}
              />
            )}
          </aside>
        </ToolSidebar>
        {children}
      </div>
      {details && (
        <FileDetails entry={details} root={workspace.path} onClose={() => setDetails(undefined)} />
      )}
      {action && (
        <FileNameDialog
          deviceId={device.id}
          workspaceId={workspace.id}
          targetOS={device.environment?.os}
          action={action}
          blocked={action.kind === "rename" && savingWithin(action.entry.path)}
          rename={({ path, version }, name) =>
            renameFile(store, { ...target, path, version }, name)
          }
          onClose={() => setAction(undefined)}
          onDone={(result) => {
            setAction(undefined);
            setNotice(result.from ? "renamed" : "created");
            if (result.from) {
              moveViewPaths([{ from: result.from, to: result.to }]);
            }

            clearSelection();
          }}
        />
      )}
    </div>
  );
}
