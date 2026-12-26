import { memo, useEffect, useMemo, useState, type ReactElement, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { FileIcon } from "../components/file-icon";
import {
  ChevronDown,
  ChevronRight,
  File,
  Folder,
  Link,
  MoreHorizontal,
  Pencil,
  Copy,
  FolderInput,
  Trash2,
  Download,
  Info,
  Upload,
  FolderPlus,
} from "lucide-react";
import type { Entry } from "@kiteline/shared/protocol";
import { Button } from "../components/ui/button";
import { Menu, MenuContent, MenuItem, MenuTrigger, createMenuHandle } from "../components/ui/menu";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "../components/ui/context-menu";
import type { DirectoryPage } from "./use-browser";
import { formatBytes, unavailableEntryLabel } from "./format";
import { FileGitMarker } from "../git/file-git-marker";
import { fileGitMarker, type FileGitMarkers } from "../git/file-tree-status";
import { deviceAbsolutePath } from "./paths";
import { hasSourceVersion, type SelectedEntry } from "./selection";

export interface FileExplorerActions {
  savingWithin(path: string): boolean;
  openFolder(path: string): void;
  openFile(entry: Entry, focusContent?: boolean): void;
  select(entry: SelectedEntry): void;
  rename(entry: SelectedEntry): void;
  upload(path: string): void;
  newDirectory(path: string): void;
  operate(kind: "copy" | "move" | "delete", entry: SelectedEntry): void;
  download(entry: Entry): void;
  loadMore(path: string): void;
  details(entry: Entry): void;
}

export function explorerPaths(
  path: string,
  pages: Record<string, DirectoryPage>,
  expanded: ReadonlySet<string>,
  mobile: boolean,
): string[] {
  const paths = [path];

  if (mobile) {
    return paths;
  }

  for (const entry of pages[path]?.listing?.entries.items ?? []) {
    if (
      entry.path &&
      (entry.kind === "directory" || entry.kind === "symlink") &&
      expanded.has(entry.path)
    ) {
      paths.push(...explorerPaths(entry.path, pages, expanded, mobile));
    }
  }

  return paths;
}

export function FileExplorer({
  path,
  active,
  depth = 0,
  pages,
  expanded,
  selected,
  currentFile,
  mobile,
  selecting,
  disabled,
  actions,
  rootPath,
  gitMarkers,
  throughSymlink = false,
}: {
  path: string;
  active: boolean;
  depth?: number;
  pages: Record<string, DirectoryPage>;
  expanded: Set<string>;
  selected: ReadonlyMap<string, Entry>;
  currentFile?: string;
  mobile: boolean;
  selecting: boolean;
  disabled: boolean;
  actions: FileExplorerActions;
  rootPath?: string;
  gitMarkers?: FileGitMarkers;
  throughSymlink?: boolean;
}): ReactElement {
  const { t } = useTranslation();

  const [menuHandle] = useState(() => createMenuHandle<string>());
  const page = pages[path];
  const logicalPath = rootPath && (path === "." ? rootPath : deviceAbsolutePath(rootPath, path));
  const resolvedPath = page?.listing?.resolvedPath;

  const normalizeSeparators = (value: string): string =>
    value.replace(/\\/g, "/").replace(/\/$/, "");

  const enteredSymlink =
    throughSymlink ||
    !!(
      logicalPath &&
      resolvedPath &&
      normalizeSeparators(logicalPath) !== normalizeSeparators(resolvedPath)
    );

  const busy = page?.busy ?? active;
  const rowStyle = useMemo(() => ({ paddingLeft: 8 + depth * 14 }), [depth]);

  function menuItems(entry: SelectedEntry): ReactElement {
    return (
      <>
        <p className="max-w-72 break-all px-2 py-1 text-xs text-muted-foreground">{entry.path}</p>
        {entry.kind === "directory" && (
          <>
            <MenuItem onClick={() => actions.upload(entry.path)}>
              <Upload />
              {t(($) => $.files.uploadFiles)}
            </MenuItem>
            <MenuItem onClick={() => actions.newDirectory(entry.path)}>
              <FolderPlus />
              {t(($) => $.files.newDirectory)}
            </MenuItem>
          </>
        )}
        <MenuItem onClick={() => actions.details(entry)}>
          <Info />
          {t(($) => $.files.details)}
        </MenuItem>
        {(entry.kind === "file" || entry.kind === "symlink") && (
          <MenuItem onClick={() => actions.download(entry)}>
            <Download />
            {t(($) => $.common.download)}
          </MenuItem>
        )}
        {entry.kind !== "other" && (
          <MenuItem onClick={() => actions.operate("copy", entry)}>
            <Copy />
            {t(($) => $.common.copy)}
          </MenuItem>
        )}
        <MenuItem disabled={actions.savingWithin(entry.path)} onClick={() => actions.rename(entry)}>
          <Pencil />
          {t(($) => $.common.rename)}
        </MenuItem>
        <MenuItem
          disabled={actions.savingWithin(entry.path)}
          onClick={() => actions.operate("move", entry)}
        >
          <FolderInput />
          {t(($) => $.common.move)}
        </MenuItem>
        <MenuItem
          disabled={actions.savingWithin(entry.path)}
          onClick={() => actions.operate("delete", entry)}
        >
          <Trash2 />
          {t(($) => $.common.delete)}
        </MenuItem>
        {entry.kind === "symlink" && (
          <MenuItem onClick={() => actions.openFolder(entry.path)}>
            <Folder />
            {t(($) => $.files.openLinkDirectory)}
          </MenuItem>
        )}
      </>
    );
  }

  function entryDescription(entry: Entry): string {
    if (entry.unavailableReason) {
      return unavailableEntryLabel(entry.unavailableReason);
    }

    if (entry.kind === "other") {
      return t(($) => $.files.specialFile);
    }

    return formatBytes(entry.size);
  }

  return (
    <div aria-busy={busy}>
      {page?.listing?.entries.items.map((entry, index) => {
        const selectable = hasSourceVersion(entry);
        const folder = entry.kind === "directory";
        let Icon: typeof File;

        if (folder) {
          Icon = Folder;
        } else if (entry.kind === "symlink") {
          Icon = Link;
        } else {
          Icon = File;
        }

        const open = !!entry.path && expanded.has(entry.path);

        return (
          <div key={entry.path ?? `invalid-${index}`}>
            <div
              data-entry-path={entry.path}
              className={`group flex min-h-8 items-center pr-1 max-desk:min-h-11 ${currentFile === entry.path ? "bg-primary-soft" : "hover:bg-muted"}`}
              style={rowStyle}
            >
              {selecting && (
                <label className="flex size-8 shrink-0 cursor-pointer items-center justify-center max-desk:size-11">
                  <input
                    type="checkbox"
                    aria-label={t(($) => $.files.selectNamed, { name: entry.name })}
                    checked={!!entry.path && selected.has(entry.path)}
                    disabled={!selectable || disabled}
                    onChange={() => selectable && actions.select(entry)}
                    className="size-4 accent-primary"
                  />
                </label>
              )}
              <EntryContextMenu version={entry.version} disabled={!selectable || disabled}>
                <ContextMenuTrigger
                  render={
                    <button
                      className="flex min-h-8 min-w-0 flex-1 items-center gap-2 text-left disabled:opacity-50 max-desk:min-h-11"
                      disabled={!entry.path || disabled}
                      title={entry.linkTarget ? `${entry.name} -> ${entry.linkTarget}` : entry.name}
                      onClick={() =>
                        folder ? actions.openFolder(entry.path!) : actions.openFile(entry)
                      }
                      onKeyDown={(event) => {
                        if (
                          event.key !== "Enter" ||
                          event.ctrlKey ||
                          event.altKey ||
                          event.metaKey ||
                          event.shiftKey ||
                          folder
                        ) {
                          return;
                        }

                        event.preventDefault();
                        actions.openFile(entry, true);
                      }}
                    >
                      {!mobile &&
                        folder &&
                        (open ? (
                          <ChevronDown size={13} className="shrink-0" />
                        ) : (
                          <ChevronRight size={13} className="shrink-0" />
                        ))}
                      {entry.kind === "file" ? (
                        <FileIcon path={entry.name} />
                      ) : (
                        <Icon
                          size={16}
                          className={`shrink-0 ${folder ? "text-primary" : "text-muted-foreground"}`}
                        />
                      )}
                      <span className="min-w-0 flex-1 truncate whitespace-pre text-sm">
                        {entry.name}
                      </span>
                      <FileGitMarker
                        marker={
                          gitMarkers
                            ? fileGitMarker({
                                markers: gitMarkers,
                                entry,
                                throughSymlink: enteredSymlink,
                              })
                            : undefined
                        }
                      />
                      {(entry.unavailableReason ||
                        entry.kind === "file" ||
                        entry.kind === "other") && (
                        <span className="shrink-0 text-[11px] text-muted-foreground">
                          {entryDescription(entry)}
                        </span>
                      )}
                      {mobile && folder && (
                        <ChevronRight size={16} className="shrink-0 text-muted-foreground" />
                      )}
                    </button>
                  }
                />
                <ContextMenuContent>{selectable && menuItems(entry)}</ContextMenuContent>
              </EntryContextMenu>

              {selectable && (
                <EntryMenuTrigger
                  handle={menuHandle}
                  version={entry.version}
                  name={entry.name}
                  t={t}
                  disabled={disabled}
                />
              )}
            </div>
            {!mobile && (folder || entry.kind === "symlink") && open && (
              <FileExplorer
                {...{
                  pages,
                  active,
                  expanded,
                  selected,
                  currentFile,
                  mobile,
                  selecting,
                  disabled,
                  actions,
                  rootPath,
                  gitMarkers,
                }}
                throughSymlink={enteredSymlink || entry.kind === "symlink"}
                path={entry.path!}
                depth={depth + 1}
              />
            )}
          </div>
        );
      })}
      {busy && !page?.listing && (
        <p role="status" className="px-3 py-2 text-xs text-muted-foreground">
          {t(($) => $.common.reading)}
        </p>
      )}
      {page?.listing?.entries.items.length === 0 && (
        <p className="px-3 py-3 text-xs text-muted-foreground">
          {t(($) => $.files.emptyDirectory)}
        </p>
      )}
      {page?.listing?.entries.truncated && (
        <Button
          variant="ghost"
          className="w-full"
          disabled={page.busy || disabled}
          onClick={() => actions.loadMore(path)}
        >
          {t(($) => $.common.more)}
        </Button>
      )}
      <Menu handle={menuHandle}>
        {({ payload }) => {
          const entry = page?.listing?.entries.items.find((item) => item.version === payload);

          let content: ReactElement | null = null;

          if (entry && hasSourceVersion(entry)) {
            content = menuItems(entry);
          } else if (payload) {
            content = <CloseMissingMenu handle={menuHandle} />;
          }

          return <MenuContent>{content}</MenuContent>;
        }}
      </Menu>
    </div>
  );
}

function EntryContextMenu({
  version,
  disabled,
  children,
}: {
  version?: string;
  disabled: boolean;
  children: ReactNode;
}): ReactElement {
  // Keep focus on the same row across refreshes without rerendering every sibling on open.
  const [openedVersion, setOpenedVersion] = useState<string>();

  return (
    <ContextMenu
      disabled={disabled}
      open={!!version && version === openedVersion}
      onOpenChange={(open) => setOpenedVersion(open ? version : undefined)}
    >
      {children}
    </ContextMenu>
  );
}

const EntryMenuTrigger = memo(function EntryMenuTrigger({
  handle,
  version,
  name,
  t,
  disabled,
}: {
  handle: ReturnType<typeof createMenuHandle<string>>;
  version: string;
  name: string;
  t: TFunction;
  disabled: boolean;
}) {
  return (
    <MenuTrigger
      handle={handle}
      payload={version}
      render={
        <Button
          variant="ghost"
          size="icon"
          className="row-more"
          aria-label={t(($) => $.files.actionsNamed, { name })}
          disabled={disabled}
        />
      }
    >
      <MoreHorizontal />
    </MenuTrigger>
  );
});

function CloseMissingMenu({ handle }: { handle: ReturnType<typeof createMenuHandle<string>> }) {
  useEffect(() => {
    handle.close();
  }, [handle]);

  return null;
}
