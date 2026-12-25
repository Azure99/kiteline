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
import { rpc } from "../lib/api";
import { ToolHeader, ToolSidebar } from "../components/tool-layout";
import { Button } from "../components/ui/button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../components/ui/menu";
import { useMobile } from "../lib/use-mobile";
import {
  currentRoute,
  isWorkspaceRoute,
  updateWorkspaceQuery,
  useRoute,
  type WorkspaceQuery,
  type NavigationOptions,
} from "../lib/navigation";
import { FileExplorer, explorerPaths, type FileExplorerActions } from "./explorer";
import { FileDetails } from "./file-details";
import { FileNameDialog, type NameAction } from "./name-dialog";
import { isWithin, movedPath, parentPath } from "./paths";
import { useFileBrowser } from "./use-browser";
import { reconcileFileSelection } from "./selection";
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
  onOpenContent,
  searchActionRef,
  navigationHost,
  onShowNavigationResults,
  onCloseNavigation,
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
  onOpenContent(): void;
  searchActionRef: RefObject<FileSearchHandle | null>;
  navigationHost: HTMLElement | null;
  onShowNavigationResults(): void;
  onCloseNavigation(): void;
  onOpenFile(request: OpenFileRequest): void;
  store: DraftStore;
  onUpload(files: File[], folder: string): void;
  onOperation(action: FileAction, folder: string): void;
  children: ReactNode;
  gitMarkers?: FileGitMarkers;
}): ReactElement {
  const displayState = useDeviceDisplayStates();
  const deviceState = displayState(device);
  const { t, i18n } = useTranslation();

  const route = useRoute();
  const searching = route.query.search === true;
  const directoryVisible = browsing && !searching;
  const mobile = useMobile();
  const folder = route.query.folder ?? ".";
  const reveal = route.query.reveal;
  const rootTree = !mobile && !reveal;
  const [expanded, setExpanded] = useState(new Set(["."]));
  // A paged refresh can move selected entries outside the currently loaded window.
  const [selected, setSelected] = useState(new Map<string, Entry>());
  const [selecting, setSelecting] = useState(false);
  const [action, setAction] = useState<NameAction>();
  const [details, setDetails] = useState<Entry>();
  const [directoryDrop, setDirectoryDrop] = useState(false);
  const [notice, setNotice] = useState<"renamed" | "created">();
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadFolder = useRef(folder);
  const searchRegion = useRef<HTMLElement>(null);
  const moreMenu = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLElement>(null);
  const previousFolder = useRef(folder);
  const enabled = deviceState.operable;
  const directoryActive = directoryVisible && enabled;

  function folderLabel(path: string): string {
    return path === "." ? workspace.name : path;
  }

  const onListed = useCallback((listing: FileListing) => {
    setSelected((current) => reconcileFileSelection(current, listing));
  }, []);

  const onResolved = useCallback(
    (requested: string, actual: string) => {
      const current = currentRoute();
      const target = { deviceId: device.id, workspaceId: workspace.id };

      if (
        current.tool !== "files" ||
        !isWorkspaceRoute(current, target) ||
        current.query.folder !== requested
      ) {
        return;
      }

      setExpanded((old) => new Set([...old].map((path) => movedPath(path, requested, actual))));
      updateWorkspaceQuery(target, { folder: actual }, { replace: true });
    },
    [device.id, workspace.id],
  );

  const { pages, load, forget, source } = useFileBrowser(
    device.id,
    workspace.id,
    onListed,
    onResolved,
  );

  const explorerPath = rootTree ? "." : folder;

  const shownPaths = useMemo(
    () => explorerPaths(explorerPath, pages, expanded, mobile),
    [explorerPath, pages, expanded, mobile],
  );

  useLayoutEffect(
    () => source.setActive(directoryActive, shownPaths),
    [source, directoryActive, shownPaths],
  );

  const directoryUnavailable = deviceState.status !== "online" && !pages[explorerPath]?.listing;

  useEffect(() => {
    const previous = previousFolder.current;

    if (previous === folder) {
      return;
    }

    const returning = mobile && parentPath(previous) === folder;
    const page = pages[folder];

    if (returning && (!page || page.busy)) {
      return;
    }

    previousFolder.current = folder;
    if (!returning) {
      return;
    }

    // The parent URL cannot identify the child just left; use its existing full path once.
    const row = Array.from(
      list.current?.querySelectorAll<HTMLElement>("[data-entry-path]") ?? [],
    ).find((element) => element.dataset.entryPath === previous);

    row?.scrollIntoView({ block: "center" });
  }, [folder, mobile, pages]);

  useWorkspaceChanges({
    deviceId: device.id,
    workspaceId: workspace.id,
    path: folder,
    active: directoryActive,
    handle: source,
  });

  const { error: revealError } = useRead({
    enabled: directoryActive && !!reveal && device.environment?.os === "macos",
    resource: deviceFilesResource(device.id),
    dependencies: [device.id, workspace.id, reveal],
    read: ({ signal }) =>
      reveal
        ? rpc(device.id, "files.inspect", { workspaceId: workspace.id, path: reveal }, signal)
        : Promise.resolve(undefined),
    receive: (result) => {
      if (!result) {
        return;
      }

      const { entry } = result;
      const target = { deviceId: device.id, workspaceId: workspace.id };
      const current = currentRoute();

      if (
        !entry.path ||
        entry.path === reveal ||
        !isWorkspaceRoute(current, target) ||
        current.tool !== "files" ||
        current.query.reveal !== reveal
      ) {
        return;
      }

      updateWorkspaceQuery(
        target,
        { reveal: entry.path, folder: parentPath(entry.path) },
        { replace: true },
      );
    },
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

  const target = { deviceId: device.id, workspaceId: workspace.id };

  function updateQuery(query: WorkspaceQuery, options: NavigationOptions = {}) {
    updateWorkspaceQuery(target, query, { ...fileNavigationView(memory), ...options });
  }

  function enter(path: string): void {
    if (mobile) {
      setSelected(new Map());
    }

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

    if (explorerPaths(nextRoot, pages, next, mobile).includes(path)) {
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

  function download(path: string) {
    downloadFile({ deviceId: device.id, workspaceId: workspace.id, path });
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

    setSelected(new Map());
  });

  useEffect(() => {
    window.addEventListener("kiteline:files-operated", operated);

    return () => window.removeEventListener("kiteline:files-operated", operated);
  }, []);

  const selectedEntries = [...selected.values()];

  const downloadable = selectedEntries.filter(
    (entry) => entry.kind === "file" || entry.kind === "symlink",
  );

  function selectedAction(kind: FileAction["kind"]) {
    const chosen = selectedEntries.filter(
      (entry) =>
        !selectedEntries.some(
          (other) =>
            other.path !== entry.path &&
            other.kind === "directory" &&
            isWithin(entry.path!, other.path!),
        ),
    );

    if (chosen.length) {
      onOperation({ kind, entries: chosen }, folder);
    }
  }

  const savingWithin = (path: string) => store.savingWithin(device.id, workspace.id, path);

  const explorerActions: FileExplorerActions = {
    savingWithin,
    openFolder: enter,
    openFile: open,
    select(entry) {
      const path = entry.path!;

      setSelected((old) => {
        const next = new Map(old);

        if (next.has(path)) {
          next.delete(path);
        } else {
          next.set(path, entry);
        }

        return next;
      });
    },
    rename: (entry) => setAction({ kind: "rename", entry }),
    upload: chooseUpload,
    newDirectory: (parent) => setAction({ kind: "directory", parent }),
    operate: (kind, entry) => onOperation({ kind, entries: [entry] }, folder),
    download: (entry) => download(entry.path!),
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
          ref={searchRegion}
          actionRef={searchActionRef}
          navigationHost={navigationHost}
          store={store}
          onShowCandidates={onShowNavigationResults}
          onCloseNavigation={onCloseNavigation}
          onShowContent={onOpenContent}
          deviceId={device.id}
          workspaceId={workspace.id}
          workspaceName={workspace.name}
          active={browsing && searching}
          contentVisible={contentVisible}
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
            searching
              ? "hidden"
              : "flex min-h-10 shrink-0 items-center gap-1 border-b border-border px-2"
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
          {!mobile && (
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
          )}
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
            <MenuContent
              ref={moreMenu}
              finalFocus={
                searching
                  ? () => {
                      // Base UI refocuses a function target even after focus left the menu,
                      // so return false then to keep the user's new focus.
                      const region = searchRegion.current;

                      if (!region) {
                        return false;
                      }

                      const activeElement = region.ownerDocument.activeElement;

                      if (
                        activeElement !== region.ownerDocument.body &&
                        !moreMenu.current?.contains(activeElement)
                      ) {
                        return false;
                      }

                      return region;
                    }
                  : undefined
              }
            >
              {mobile && (
                <MenuItem
                  disabled={!enabled}
                  onClick={() => {
                    searchActionRef.current?.showSearch();
                    updateQuery({ search: true });
                  }}
                >
                  <Search />
                  {t(($) => $.files.searchFiles)}
                </MenuItem>
              )}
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
              <MenuItem
                onClick={() => {
                  setSelecting((value) => !value);
                  setSelected(new Map());
                }}
              >
                <ListChecks />
                {selecting ? t(($) => $.files.finishSelection) : t(($) => $.files.selectFiles)}
              </MenuItem>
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
        {!searching && !!selected.size && (
          <div className="flex min-h-10 shrink-0 items-center gap-2 border-b border-border px-3">
            <span className="mr-auto text-xs">
              {selected.size.toLocaleString(i18n.resolvedLanguage)}
            </span>
            <IconButton
              label={t(($) => $.files.downloadSelected)}
              disabled={!enabled || !downloadable.length}
              onClick={async () => {
                // Blink drops excess downloads in its per-frame burst window. Await each gap
                // so delayed timers cannot release the whole batch together.
                for (const [index, entry] of downloadable.entries()) {
                  if (index) {
                    await new Promise((resolve) => setTimeout(resolve, downloadSpacingMs));
                  }

                  download(entry.path!);
                }
              }}
            >
              <Download />
            </IconButton>
            <IconButton
              label={t(($) => $.files.copySelected)}
              disabled={!enabled}
              onClick={() => selectedAction("copy")}
            >
              <Copy />
            </IconButton>
            <IconButton
              label={t(($) => $.files.moveSelected)}
              disabled={!enabled || [...selected.keys()].some(savingWithin)}
              onClick={() => selectedAction("move")}
            >
              <FolderInput />
            </IconButton>
            <IconButton
              label={t(($) => $.common.delete)}
              disabled={!enabled || [...selected.keys()].some(savingWithin)}
              onClick={() => selectedAction("delete")}
            >
              <Trash2 />
            </IconButton>
          </div>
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
                {...{ pages, expanded, selected, mobile, selecting }}
                currentFile={currentFile ?? reveal ?? undefined}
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
          blocked={action.kind === "rename" && savingWithin(action.entry.path!)}
          rename={(path, name) =>
            renameFile(store, { deviceId: device.id, workspaceId: workspace.id, path }, name)
          }
          onClose={() => setAction(undefined)}
          onDone={(result) => {
            setAction(undefined);
            setNotice(result.from ? "renamed" : "created");
            if (result.from) {
              moveViewPaths([{ from: result.from, to: result.to }]);
            }

            setSelected(new Map());
          }}
        />
      )}
    </div>
  );
}
