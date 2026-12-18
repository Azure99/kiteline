import { useRead } from "../lib/use-read";
import type { ReadOptions } from "../lib/read-controller";
import { useDeviceDisplayStates } from "./use-device-connection-status";
import { ErrorNotice } from "../components/error-notice";
import { useTranslation } from "react-i18next";
import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { ArrowRight, ArrowUp, File, Folder, FolderPlus, HardDrive, House } from "lucide-react";
import {
  checkEntryName,
  type AgentEnvironment,
  type DirectoryListing,
  type Workspace,
} from "@kiteline/shared/protocol";
import { rpc } from "../lib/api";
import { cursorRpc, releaseCursor } from "../lib/cursors";
import { classifyReadFailure } from "../lib/read-failure";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { IconButton } from "../components/icon-button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../components/ui/menu";
import { unavailableEntryLabel } from "../files/format";
import { deviceFilesResource } from "../files/read-resource";

type DirectoryActionError = { kind: "invalid-name" } | { kind: "mkdir" | "add"; cause: unknown };

interface DirectoryPage {
  listing: DirectoryListing;
  index: number;
}

export function DirectoryDialog({
  deviceId,
  environment,
  lastSeenAt,
  onAdded,
  onClose,
}: {
  deviceId: string;
  environment?: AgentEnvironment;
  lastSeenAt?: string | null;
  onAdded: (workspace: Workspace) => void;
  onClose: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const displayState = useDeviceDisplayStates()(deviceId);

  const [path, setPath] = useState(environment?.homePath);
  const [input, setInput] = useState(environment?.homePath ?? "");
  const [shown, setShown] = useState<DirectoryPage>();
  const current = useRef<DirectoryPage>(undefined);
  const listing = shown?.listing;
  const homePath = environment?.homePath;
  const [actionError, setActionError] = useState<DirectoryActionError>();
  const [writing, setWriting] = useState(false);
  const environmentAvailable = environment !== undefined;
  const inputMatchesListing = listing !== undefined && input === listing.path;
  const [newName, setNewName] = useState<string>();
  const requestedPage = useRef<number>(undefined);
  const mounted = useRef(false);
  const ownedCursor = useRef<string>(undefined);
  const cleanup = useRef(new Set<Promise<void>>());
  const { busy: reading, error: readError, handle } = useRead(directoryOptions(path));
  const busy = reading || writing || !environmentAvailable;

  // Match the reader's layout cleanup before any late write result can resume.
  useLayoutEffect(() => {
    mounted.current = true;

    return () => {
      mounted.current = false;
    };
  }, [deviceId]);

  useEffect(() => {
    if (path !== undefined || homePath === undefined) {
      return;
    }

    setPath(homePath);
    setInput(homePath);
  }, [path, homePath]);

  function releaseOwnedCursor(): void {
    const cursor = ownedCursor.current;

    ownedCursor.current = undefined;
    if (!cursor) {
      return;
    }

    const pending = releaseCursor(deviceId, "directory", cursor);
    const waiting = cleanup.current;

    waiting.add(pending);
    void pending.then(() => waiting.delete(pending));
  }

  function directoryOptions(absolutePath: string | undefined): ReadOptions<DirectoryPage> {
    return {
      enabled: environmentAvailable && absolutePath !== undefined && displayState.operable,
      resource: deviceFilesResource(deviceId),
      dependencies: [deviceId, absolutePath, lastSeenAt, JSON.stringify(environment)],
      cancelled: releaseOwnedCursor,
      read: async ({ signal, recovered, commit }) => {
        if (absolutePath === undefined) {
          throw new Error("A directory path is required");
        }

        if (recovered) {
          cleanup.current = new Set();
        }

        const previous = current.current;
        let target = requestedPage.current ?? previous?.index ?? 0;
        let cursor: string | undefined;
        let index = 0;

        if (
          !recovered &&
          previous?.listing.path === absolutePath &&
          target === previous.index + 1 &&
          ownedCursor.current === previous.listing.entries.nextCursor
        ) {
          cursor = ownedCursor.current;
          if (cursor) {
            index = target;
          }
        }

        if (!cursor) {
          releaseOwnedCursor();
        }

        await Promise.all(cleanup.current);
        signal.throwIfAborted();
        while (true) {
          let result: DirectoryListing;

          try {
            const request = cursorRpc(
              deviceId,
              "directories.list",
              { absolutePath, cursor },
              signal,
            );

            const settled = request.then(
              () => undefined,
              () => undefined,
            );

            const waiting = cleanup.current;

            waiting.add(settled);
            void settled.then(() => waiting.delete(settled));
            result = await request;
          } catch (error) {
            if (signal.aborted) {
              throw error;
            }

            const failure = classifyReadFailure(error);

            // Rejection before forwarding keeps this page, including a duplicate request ID.
            if (failure.cursor === "not-forwarded" || failure.cursor === "request-id-conflict") {
              throw error;
            }

            releaseOwnedCursor();
            if (!cursor || failure.cursor !== "expired") {
              throw error;
            }

            requestedPage.current = 0;
            target = 0;
            cursor = undefined;
            index = 0;
            await Promise.all(cleanup.current);
            signal.throwIfAborted();
            continue;
          }

          if (
            !commit(() => {
              ownedCursor.current = result.entries.nextCursor;
            })
          ) {
            await releaseCursor(deviceId, "directory", result.entries.nextCursor);
            signal.throwIfAborted();
          }

          if (index < target && result.entries.nextCursor) {
            cursor = result.entries.nextCursor;
            index++;
            continue;
          }

          return { listing: result, index };
        }
      },
      receive(accepted) {
        current.current = accepted;
        requestedPage.current = undefined;
        setShown(accepted);
        setInput((value) => (value === absolutePath ? accepted.listing.path : value));
      },
    };
  }

  function selectPath(value: string): void {
    setActionError(undefined);
    setInput(value);
    current.current = undefined;
    setShown(undefined);
    requestedPage.current = undefined;
    setPath(value);
  }

  function go(value: string): void {
    selectPath(value);
    if (value === path) {
      void handle.refresh();
    }
  }

  function editName(value: string | undefined): void {
    setNewName(value);
    setActionError((current) => (current?.kind === "add" ? current : undefined));
  }

  async function add(): Promise<void> {
    if (busy || readError || !inputMatchesListing) {
      return;
    }

    setWriting(true);
    setActionError(undefined);
    try {
      const workspace = await rpc(deviceId, "workspaces.add", {
        absolutePath: listing.path,
      });

      if (mounted.current) {
        onAdded(workspace);
      }
    } catch (error) {
      setActionError({ kind: "add", cause: error });
    } finally {
      setWriting(false);
    }
  }

  async function mkdir(): Promise<void> {
    if (!listing) {
      return;
    }

    try {
      checkEntryName(newName, environment?.os);
    } catch {
      setActionError({ kind: "invalid-name" });

      return;
    }

    const finish = handle.beginWrite();

    setWriting(true);
    setActionError(undefined);
    try {
      const result = await rpc(deviceId, "directories.mkdir", {
        absolutePath: `${listing.path.replace(/\/$/, "")}/${newName}`,
      });

      if (mounted.current) {
        handle.stop();
        setNewName(undefined);
        selectPath(result.path);
      }
    } catch (error) {
      setActionError({ kind: "mkdir", cause: error });
    } finally {
      setWriting(false);
      void finish();
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !writing) {
          onClose();
        }
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t(($) => $.devices.addWorkspace)}</DialogTitle>
        </DialogHeader>
        <div className="scroll-area flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4">
          <form
            className="flex items-center gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              go(input);
            }}
          >
            <Menu>
              <MenuTrigger
                disabled={busy}
                render={<IconButton label={t(($) => $.devices.rootDirectories)} />}
              >
                <HardDrive />
              </MenuTrigger>
              <MenuContent>
                {environment?.rootPaths.map((root) => (
                  <MenuItem key={root} onClick={() => go(root)}>
                    {root}
                  </MenuItem>
                ))}
                {environment && (
                  <MenuItem onClick={() => go(environment.homePath)}>
                    <House />
                    {environment.homePath}
                  </MenuItem>
                )}
              </MenuContent>
            </Menu>
            <IconButton
              label={t(($) => $.files.parentDirectory)}
              disabled={busy || !listing?.parentPath}
              onClick={() => go(listing!.parentPath!)}
            >
              <ArrowUp />
            </IconButton>
            <Input
              aria-label={t(($) => $.devices.absolutePath)}
              disabled={!environmentAvailable}
              readOnly={reading || writing}
              value={input}
              onChange={(event) => setInput(event.target.value)}
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
            <IconButton label={t(($) => $.devices.goDirectory)} disabled={busy} type="submit">
              <ArrowRight />
            </IconButton>
            <IconButton
              label={t(($) => $.files.newDirectory)}
              disabled={busy || !listing}
              onClick={() => editName("")}
            >
              <FolderPlus />
            </IconButton>
          </form>
          {listing && !inputMatchesListing && (
            <>
              <p className="break-all text-xs text-muted-foreground">{listing.path}</p>
              <p className="text-sm text-muted-foreground">{t(($) => $.devices.goBeforeSelect)}</p>
            </>
          )}
          {!environment && displayState.status === "online" && (
            <p role="alert" className="text-sm text-destructive">
              {t(($) => $.devices.environmentUnavailable)}
            </p>
          )}
          {newName !== undefined && (
            <form
              className="flex gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void mkdir();
              }}
            >
              <Input
                aria-label={t(($) => $.devices.newDirectoryName)}
                disabled={!environmentAvailable}
                readOnly={reading || writing}
                value={newName}
                onChange={(event) => editName(event.target.value)}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoFocus
              />
              <Button type="submit" disabled={busy}>
                {t(($) => $.devices.new)}
              </Button>
              <Button variant="ghost" disabled={writing} onClick={() => editName(undefined)}>
                {t(($) => $.common.cancel)}
              </Button>
            </form>
          )}
          {actionError?.kind === "invalid-name" && (
            <p role="alert" className="text-sm text-destructive">
              {t(($) => $.devices.directoryNameRequired)}
            </p>
          )}
          {actionError && actionError.kind !== "invalid-name" && (
            <div role="alert" className="text-sm text-destructive">
              <ErrorNotice error={actionError.cause} />
            </div>
          )}
          {!!readError && (
            <div role="alert" className="text-sm text-destructive">
              <ErrorNotice error={readError} />
            </div>
          )}
          <div className="min-h-40 shrink-0" aria-busy={busy}>
            {listing?.entries.items.map((entry, index) => (
              <button
                className="flex min-h-9 w-full items-center gap-3 rounded px-2 py-1.5 text-left hover:bg-muted disabled:opacity-50 max-desk:min-h-11"
                key={entry.path ?? index}
                disabled={busy || !entry.path || !["directory", "symlink"].includes(entry.kind)}
                onClick={() => go(entry.path!)}
              >
                {entry.kind === "file" ? (
                  <File size={17} className="shrink-0 text-muted-foreground" />
                ) : (
                  <Folder size={17} className="shrink-0 text-primary" />
                )}
                <span className="min-w-0 break-all">{entry.name}</span>
                {entry.unavailableReason && (
                  <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                    {unavailableEntryLabel(entry.unavailableReason)}
                  </span>
                )}
                {entry.kind === "symlink" && (
                  <span className="ml-auto text-xs text-muted-foreground">
                    {t(($) => $.devices.link)}
                  </span>
                )}
              </button>
            ))}
            {!listing && !readError && displayState.status !== "online" && (
              <p role="status" className="p-3 text-sm text-muted-foreground">
                {t(($) => $.common[displayState.text])}
              </p>
            )}
            {environment && busy && displayState.status === "online" && (
              <p role="status" className="p-3 text-sm text-muted-foreground">
                {t(($) => $.common.reading)}
              </p>
            )}
            {listing?.entries.items.length === 0 && !busy && (
              <p className="p-3 text-sm text-muted-foreground">
                {t(($) => $.files.emptyDirectory)}
              </p>
            )}
          </div>
          {listing?.entries.nextCursor && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                const page = current.current;

                if (!page?.listing.entries.nextCursor) {
                  return;
                }

                requestedPage.current = page.index + 1;
                void handle.refresh();
              }}
            >
              {t(($) => $.common.nextPage)}
            </Button>
          )}
        </div>
        <DialogFooter>
          <DialogClose disabled={writing} render={<Button variant="outline" />}>
            {t(($) => $.common.cancel)}
          </DialogClose>
          <Button disabled={busy || !inputMatchesListing || !!readError} onClick={() => void add()}>
            {t(($) => $.devices.selectDirectory)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
