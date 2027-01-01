import { memo, useEffect, useMemo, useState, type ReactElement, type ReactNode } from "react";
import type { TFunction } from "i18next";
import type { ListSelection } from "../components/list-selection";
import { useTranslation } from "react-i18next";
import { FileIcon } from "../components/file-icon";
import {
  ListChecks,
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
import { canDownloadEntry, hasSourceVersion, type SelectedEntry } from "./selection";

export interface FileExplorerActions {
  savingWithin(path: string): boolean;
  openFolder(path: string): void;
  openFile(entry: Entry, focusContent?: boolean): void;
  selection: ListSelection<SelectedEntry>;
  startSelection(entry: SelectedEntry): void;
  rename(entry: SelectedEntry): void;
  upload(path: string): void;
  newDirectory(path: string): void;
  operate(kind: "copy" | "move" | "delete", entries: SelectedEntry[]): void;
  download(entries: SelectedEntry[]): void;
  loadMore(path: string): void;
  details(entry: Entry): void;
}

export function explorerRows(
  path: string,
  pages: Record<string, DirectoryPage>,
  expanded: ReadonlySet<string>,
  mobile: boolean,
): { directories: string[]; items: SelectedEntry[] } {
  const directories: string[] = [];
  const items: SelectedEntry[] = [];

  function visit(directory: string): void {
    directories.push(directory);
    for (const entry of pages[directory]?.listing?.entries.items ?? []) {
      if (hasSourceVersion(entry)) {
        items.push(entry);
      }

      if (mobile || !entry.path || !expanded.has(entry.path)) {
        continue;
      }

      if (entry.kind === "directory" || entry.kind === "symlink") {
        visit(entry.path);
      }
    }
  }

  visit(path);

  return { directories, items };
}

export function FileExplorer({
  path,
  active,
  depth = 0,
  pages,
  expanded,
  selected,
  selectedCount,
  currentFile,
  reveal,
  mobile,
  selecting,
  hover,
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
  selected: ReadonlyMap<string, SelectedEntry>;
  selectedCount: number;
  currentFile?: string;
  reveal?: string;
  mobile: boolean;
  selecting: boolean;
  hover: boolean;
  disabled: boolean;
  actions: FileExplorerActions;
  rootPath?: string;
  gitMarkers?: FileGitMarkers;
  throughSymlink?: boolean;
}): ReactElement {
  const { t, i18n } = useTranslation();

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
  const indent = 14;
  const rowStyle = useMemo(() => ({ paddingLeft: 4 + depth * indent }), [depth]);

  function menuItems(entry: SelectedEntry): ReactElement {
    const targets = actions.selection.targets(entry);
    const single = targets.length === 1 ? targets[0] : undefined;
    const saving = targets.some((item) => actions.savingWithin(item.path));
    const canDownload = targets.every(canDownloadEntry);

    return (
      <>
        <p className="max-w-72 break-all px-2 py-1 text-xs text-muted-foreground">
          {single?.path ?? t(($) => $.common.selectedCount, { count: targets.length })}
        </p>
        {!hover && !selecting && (
          <MenuItem onClick={() => actions.startSelection(entry)}>
            <ListChecks />
            {t(($) => $.common.multiSelect)}
          </MenuItem>
        )}
        {single?.kind === "directory" && (
          <>
            <MenuItem onClick={() => actions.upload(single.path)}>
              <Upload />
              {t(($) => $.files.uploadFiles)}
            </MenuItem>
            <MenuItem onClick={() => actions.newDirectory(single.path)}>
              <FolderPlus />
              {t(($) => $.files.newDirectory)}
            </MenuItem>
          </>
        )}
        {single && (
          <MenuItem onClick={() => actions.details(single)}>
            <Info />
            {t(($) => $.files.details)}
          </MenuItem>
        )}
        <MenuItem disabled={!canDownload} onClick={() => actions.download(targets)}>
          <Download />
          {canDownload ? t(($) => $.common.download) : t(($) => $.common.downloadUnsupported)}
        </MenuItem>
        {targets.every((item) => item.kind !== "other") && (
          <MenuItem onClick={() => actions.operate("copy", targets)}>
            <Copy />
            {t(($) => $.common.copy)}
          </MenuItem>
        )}
        {single && (
          <MenuItem disabled={saving} onClick={() => actions.rename(single)}>
            <Pencil />
            {t(($) => $.common.rename)}
          </MenuItem>
        )}
        <MenuItem disabled={saving} onClick={() => actions.operate("move", targets)}>
          <FolderInput />
          {t(($) => $.common.move)}
        </MenuItem>
        <MenuItem disabled={saving} onClick={() => actions.operate("delete", targets)}>
          <Trash2 />
          {t(($) => $.common.delete)}
        </MenuItem>
        {single?.kind === "symlink" && (
          <MenuItem onClick={() => actions.openFolder(single.path)}>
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

    const details = [entry.path ?? entry.name];

    if (entry.linkTarget) {
      details.push(entry.linkTarget);
    }

    if (entry.kind === "file") {
      details.push(formatBytes(entry.size));
    }

    if (entry.mtime) {
      details.push(new Date(entry.mtime).toLocaleString(i18n.resolvedLanguage));
    }

    return details.join(" · ");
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

        const chosen = selectable && selected.has(entry.path);
        const current: boolean = currentFile !== undefined && currentFile === entry.path;
        const located: boolean = !!reveal && reveal === entry.path && !current;

        return (
          <div key={entry.path ?? `invalid-${index}`}>
            <div
              data-entry-path={entry.path}
              data-revealed={located || undefined}
              className="list-row list-entry group flex items-center pr-1"
              style={rowStyle}
            >
              {selecting && (
                <label className="flex h-full w-11 shrink-0 cursor-pointer items-center justify-center">
                  <input
                    type="checkbox"
                    aria-label={t(($) => $.files.selectNamed, { name: entry.name })}
                    checked={chosen}
                    disabled={!selectable || disabled}
                    onChange={() => selectable && actions.selection.toggle(entry)}
                    className="size-4 accent-primary"
                  />
                </label>
              )}
              {!mobile && folder && (
                <button
                  aria-expanded={open}
                  aria-label={t(($) => (open ? $.common.collapseNamed : $.common.expandNamed), {
                    name: entry.name,
                  })}
                  disabled={disabled || !entry.path}
                  onClick={() => entry.path && actions.openFolder(entry.path)}
                  className="flex h-full w-11 shrink-0 items-center justify-center can-hover:w-4"
                >
                  {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                </button>
              )}
              <EntryContextMenu version={entry.version} disabled={!selectable || disabled}>
                <ContextMenuTrigger
                  render={
                    <button
                      className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left disabled:opacity-50"
                      disabled={!entry.path || disabled}
                      aria-current={current || undefined}
                      title={entryDescription(entry)}
                      {...(selectable
                        ? actions.selection.row(entry, (method) => {
                            if (folder) {
                              actions.openFolder(entry.path);
                            } else {
                              actions.openFile(entry, method === "keyboard");
                            }
                          })
                        : {})}
                    >
                      {entry.kind === "file" ? (
                        <FileIcon path={entry.name} />
                      ) : (
                        <Icon
                          size={16}
                          className={`shrink-0 ${folder ? "text-primary" : "text-muted-foreground"}`}
                        />
                      )}
                      <span className="min-w-0 flex-1 truncate whitespace-pre text-sm in-aria-current:font-semibold can-hover:text-[13px]">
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
                      {entry.unavailableReason && (
                        <span className="text-xs text-muted-foreground">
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

              {selectable && !selecting && (
                <EntryMenuTrigger
                  handle={menuHandle}
                  version={entry.version}
                  name={entry.name}
                  selectedCount={chosen ? selectedCount : 0}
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
                  selectedCount,
                  currentFile,
                  reveal,
                  mobile,
                  selecting,
                  hover,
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
  selectedCount,
  t,
  disabled,
}: {
  handle: ReturnType<typeof createMenuHandle<string>>;
  version: string;
  name: string;
  selectedCount: number;
  t: TFunction;
  disabled: boolean;
}) {
  const label =
    selectedCount > 1
      ? t(($) => $.common.selectedCount, { count: selectedCount })
      : t(($) => $.files.actionsNamed, { name });

  return (
    <MenuTrigger
      handle={handle}
      payload={version}
      render={
        <Button
          variant="ghost"
          size="icon"
          className="list-actions"
          aria-label={label}
          title={label}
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
