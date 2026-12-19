import { useDeviceDisplayStates } from "../devices/use-device-connection-status";
import { ErrorNotice } from "../components/error-notice";
import { useTranslation } from "react-i18next";
import {
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
  type ReactElement,
} from "react";
import { ArrowLeft, ChevronDown, GitCommitHorizontal, GitBranch } from "lucide-react";
import type { Commit, CommitFiles } from "@kiteline/shared/protocol";
import { Button } from "../components/ui/button";
import { IconButton } from "../components/icon-button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../components/ui/menu";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../components/ui/dialog";
import { rpc } from "../lib/api";
import type { ReadIO } from "../lib/read-controller";
import { useRepoRead, type RepoReadPrerequisite } from "./use-repos";
import { useMobile } from "../lib/use-mobile";
import { type DiffTarget } from "./diff-view";
import { GitFilePath } from "./view-header";
import { PageFooter } from "./page-footer";
import { HistoryPages, type HistoryPage } from "./history-pages";

export interface HistorySelection {
  commit?: Commit;
  parent?: string;
}

export interface HistoryViewHandle {
  refresh(): void;
}

interface Props {
  ref?: Ref<HistoryViewHandle>;
  deviceId: string;
  workspaceId: string;
  repoId: string;
  active: boolean;
  visible: boolean;
  headOid?: string | null;
  target?: DiffTarget;
  onTarget(target: DiffTarget, focusContent?: boolean): void;
  selection: HistorySelection;
  onBranch?: (oid: string) => void;
  discovery: RepoReadPrerequisite;
  resource: object;
}

export function HistoryView({ ref, ...props }: Props): ReactElement {
  const displayState = useDeviceDisplayStates();
  const { t, i18n } = useTranslation();

  const { deviceId, workspaceId, repoId, active, headOid } = props;
  const commitReader = useRef<HistoryViewHandle>(null);
  const [shown, setShown] = useState<HistoryPage>();
  const [pages] = useState(() => new HistoryPages(deviceId, workspaceId, repoId));
  const value = shown?.value;
  const offset = shown?.offset ?? 0;
  const [selected, setSelected] = useState<Commit | undefined>(props.selection.commit);

  function selectCommit(commit?: Commit) {
    props.selection.commit = commit;
    props.selection.parent = commit?.parents[0];
    setSelected(commit);
  }

  const {
    busy,
    error: shownError,
    refresh,
  } = useRepoRead(repoId, props.discovery, {
    enabled: active && !selected,
    dependencies: [deviceId, workspaceId, repoId, headOid],
    resource: props.resource,
    read: (io) => pages.read(io, headOid),
    receive: (page) => {
      pages.receive(page);
      setShown(page);
    },
  });

  useImperativeHandle(ref, () => ({
    refresh() {
      if (selected) {
        commitReader.current?.refresh();
      } else {
        pages.first();
        void refresh();
      }
    },
  }));

  function emptyHistoryMessage(): string {
    if (shownError || !active) {
      return "";
    }

    return busy || !value ? t(($) => $.common.reading) : t(($) => $.git.noCommits);
  }

  return (
    <>
      {!active && props.visible && (
        <div className="shrink-0">
          <p role="status" className="px-4 py-2 text-xs text-muted-foreground">
            {t(($) => $.common[displayState(deviceId).text])}
          </p>
        </div>
      )}
      {!!shownError && (
        <div className="shrink-0">
          <div
            role="alert"
            className="max-h-24 overflow-auto px-4 py-2 text-xs break-words text-destructive"
          >
            {value && <p>{t(($) => $.git.historyStale)}</p>}
            <ErrorNotice error={shownError} />
          </div>
        </div>
      )}
      <div className={`${selected ? "hidden" : "flex"} min-h-0 flex-1 flex-col`}>
        <div className="scroll-area min-h-0 flex-1 overflow-auto">
          {value?.commits.map((commit) => (
            <button
              key={commit.oid}
              onClick={() => selectCommit(commit)}
              className="flex min-h-16 w-full items-start gap-3 border-b border-border px-4 py-3 text-left hover:bg-primary-soft"
            >
              <GitCommitHorizontal className="mt-1 size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <span className="block break-words text-sm">
                  {commit.subject || commit.oid.slice(0, 8)}
                </span>
                <span className="mt-1 block break-words text-xs text-muted-foreground">
                  {commit.author} · {new Date(commit.time).toLocaleString(i18n.resolvedLanguage)}
                </span>
              </span>
              <span className="hidden font-mono text-xs text-muted-foreground desk:block">
                {commit.oid.slice(0, 8)}
              </span>
            </button>
          ))}
          {!value?.commits.length && (
            <p role="status" className="p-4 text-sm text-muted-foreground">
              {emptyHistoryMessage()}
            </p>
          )}
        </div>
        <PageFooter
          summary={
            value?.commits.length
              ? `${(offset + 1).toLocaleString(i18n.resolvedLanguage)}–${(offset + value.commits.length).toLocaleString(i18n.resolvedLanguage)}`
              : "0"
          }
          previousLabel={t(($) => $.git.previousHistory)}
          previousDisabled={!active || busy || offset === 0}
          onPrevious={() => {
            pages.previous();
            void refresh();
          }}
          nextLabel={t(($) => $.git.nextHistory)}
          nextDisabled={!active || busy || value?.nextOffset === undefined}
          onNext={() => {
            pages.next();
            void refresh();
          }}
        />
      </div>
      {selected && (
        <CommitView
          key={selected.oid}
          {...props}
          ref={commitReader}
          commit={selected}
          onBack={() => selectCommit(undefined)}
        />
      )}
    </>
  );
}

function CommitView({
  ref,
  deviceId,
  workspaceId,
  repoId,
  commit,
  active,
  visible,
  onBack,
  onBranch,
  target,
  onTarget,
  selection,
  discovery,
  resource,
}: Props & { commit: Commit; onBack: () => void }): ReactElement {
  const { t } = useTranslation();

  const [parent, setParent] = useState(selection.parent ?? commit.parents[0]);
  const [value, setValue] = useState<CommitFiles>();
  const offsets = useRef<number[]>([0]);
  const requestedOffset = useRef<number>(undefined);
  const list = useRef<HTMLElement>(null);

  const listScroll = useRef<{ top: number; left: number; path?: string; offset?: number }>({
    top: 0,
    left: 0,
  });

  useLayoutEffect(() => {
    const element = list.current;

    if (!element?.clientHeight) {
      return;
    }

    const kept = listScroll.current;

    const row = Array.from(element.querySelectorAll<HTMLElement>("[data-history-file]")).find(
      (row) => row.dataset.historyFile === kept.path,
    );

    element.scrollTop = row
      ? row.getBoundingClientRect().top -
        element.getBoundingClientRect().top +
        element.scrollTop -
        (kept.offset ?? 0)
      : kept.top;

    element.scrollLeft = kept.left;
  }, [value, visible]);

  async function readFiles({ signal, recovered }: ReadIO): Promise<CommitFiles> {
    const offset = recovered ? undefined : requestedOffset.current;
    const pageOffsets = offset === undefined ? [...offsets.current] : [offset];
    const previous = offset !== undefined && offset > 0 ? value : undefined;

    let result = await rpc(
      deviceId,
      "git.commitFiles",
      {
        workspaceId,
        repoId,
        commitOid: commit.oid,
        parentOid: parent,
        offset: pageOffsets[0] ?? 0,
      },
      signal,
    );

    if (previous) {
      result = { ...result, files: [...previous.files, ...result.files] };
    }

    for (const pageOffset of pageOffsets.slice(1)) {
      const page = await rpc(
        deviceId,
        "git.commitFiles",
        { workspaceId, repoId, commitOid: commit.oid, parentOid: parent, offset: pageOffset },
        signal,
      );

      result = { ...page, files: [...result.files, ...page.files] };
    }

    return result;
  }

  const {
    busy,
    error: shownError,
    handle,
  } = useRepoRead(repoId, discovery, {
    enabled: active,
    dependencies: [deviceId, workspaceId, repoId, commit.oid, parent],
    resource,
    read: readFiles,
    receive: (result) => {
      requestedOffset.current = undefined;
      setValue(result);
    },
  });

  useImperativeHandle(ref, () => ({
    refresh() {
      requestedOffset.current = undefined;
      void handle.refresh();
    },
  }));

  function load(offset: number): Promise<void> {
    if (!offsets.current.includes(offset)) {
      offsets.current.push(offset);
    }

    requestedOffset.current = offset;

    return handle.refresh();
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0">
        {
          <div className="flex shrink-0 items-center gap-2 border-b border-border p-2">
            <IconButton label={t(($) => $.git.backHistory)} onClick={onBack}>
              <ArrowLeft />
            </IconButton>
            <span className="min-w-0 flex-1 truncate text-xs" title={commit.subject}>
              {commit.subject}
            </span>
            <span className="font-mono text-[11px] text-muted-foreground">
              {commit.oid.slice(0, 8)}
            </span>
            {onBranch && (
              <IconButton
                label={t(($) => $.git.branchFromCommit)}
                disabled={!active}
                onClick={() => onBranch(commit.oid)}
              >
                <GitBranch />
              </IconButton>
            )}
          </div>
        }
        {commit.parents.length > 1 && (
          <div className="shrink-0 border-b border-border px-3">
            <Menu>
              <MenuTrigger render={<Button variant="ghost" />}>
                <span className="text-xs">
                  {t(($) => $.git.parentNumber, { number: commit.parents.indexOf(parent!) + 1 })} ·{" "}
                  {parent?.slice(0, 8)}
                </span>
                <ChevronDown />
              </MenuTrigger>
              <MenuContent>
                {commit.parents.map((oid, index) => (
                  <MenuItem
                    key={oid}
                    onClick={() => {
                      if (oid === parent) {
                        return;
                      }

                      offsets.current = [0];
                      requestedOffset.current = undefined;
                      listScroll.current = { top: 0, left: 0 };
                      setValue(undefined);
                      selection.parent = oid;
                      setParent(oid);
                    }}
                  >
                    {t(($) => $.git.parentNumber, { number: index + 1 })} · {oid.slice(0, 8)}
                  </MenuItem>
                ))}
              </MenuContent>
            </Menu>
          </div>
        )}
        {!!shownError && (
          <div
            role="alert"
            className="max-h-24 overflow-auto px-4 py-2 text-xs break-words text-destructive"
          >
            {value && <p>{t(($) => $.git.commitFilesStale)}</p>}
            <ErrorNotice error={shownError} />
          </div>
        )}
      </div>
      <div className="flex min-h-0 flex-1">
        <aside
          ref={list}
          onScroll={(event) => {
            const element = event.currentTarget;

            if (!element.clientHeight) {
              return;
            }

            const top = element.getBoundingClientRect().top;

            const row = Array.from(
              element.querySelectorAll<HTMLElement>("[data-history-file]"),
            ).find((row) => row.getBoundingClientRect().bottom > top);

            listScroll.current = {
              top: element.scrollTop,
              left: element.scrollLeft,
              path: row?.dataset.historyFile,
              offset: row ? row.getBoundingClientRect().top - top : undefined,
            };
          }}
          className="scroll-area min-h-0 w-full flex-1 overflow-auto"
          aria-label={t(($) => $.git.commitFiles)}
        >
          <CommitMessageView
            deviceId={deviceId}
            workspaceId={workspaceId}
            repoId={repoId}
            commit={commit}
            active={active}
            discovery={discovery}
            resource={resource}
          />
          {value?.files.map((file) =>
            file.path === undefined ? (
              <div
                key={`invalid:${file.pathError}`}
                className="border-b border-border px-3 py-2 text-xs break-all text-muted-foreground"
              >
                <span className="mr-2 font-mono">{file.status}</span>
                {t(($) => $.git.invalidPath, { path: file.pathError })}
                {file.binary && <span className="ml-2">{t(($) => $.git.binary)}</span>}
              </div>
            ) : (
              <button
                key={`path:${file.path}`}
                data-history-file={file.path}
                onKeyDown={(event) => {
                  if (
                    event.key !== "Enter" ||
                    event.ctrlKey ||
                    event.altKey ||
                    event.metaKey ||
                    event.shiftKey
                  ) {
                    return;
                  }

                  event.preventDefault();

                  onTarget(
                    { path: file.path!, side: "commit", commitOid: commit.oid, parentOid: parent },
                    true,
                  );
                }}
                onClick={() =>
                  onTarget({
                    path: file.path,
                    side: "commit",
                    commitOid: commit.oid,
                    parentOid: parent,
                  })
                }
                aria-current={
                  target?.side === "commit" &&
                  target.commitOid === commit.oid &&
                  target.parentOid === parent &&
                  target.path === file.path
                    ? "true"
                    : undefined
                }
                className={`flex min-h-8 w-full items-center gap-2 border-b border-border px-3 text-left text-xs max-desk:min-h-11 ${target?.side === "commit" && target.commitOid === commit.oid && target.parentOid === parent && target.path === file.path ? "bg-primary-soft shadow-[inset_3px_0_var(--primary)]" : "hover:bg-primary-soft"}`}
              >
                <span className="font-mono text-muted-foreground">{file.status}</span>
                <GitFilePath path={file.path} stacked />
                {!file.binary && file.additions !== undefined && file.deletions !== undefined && (
                  <span className="shrink-0 whitespace-nowrap font-mono text-[11px]">
                    <span className="text-success">+{file.additions}</span>{" "}
                    <span className="text-destructive">−{file.deletions}</span>
                  </span>
                )}
                {file.binary && (
                  <span className="text-muted-foreground">{t(($) => $.git.binary)}</span>
                )}
              </button>
            ),
          )}
          {busy && (
            <p className="p-4 text-xs text-muted-foreground">{t(($) => $.common.reading)}</p>
          )}
          {!!(value && !busy && !shownError && !value.files.length) && (
            <p className="p-4 text-xs text-muted-foreground">{t(($) => $.git.noFileChanges)}</p>
          )}
          {value?.nextOffset !== undefined && (
            <Button
              variant="ghost"
              className="w-full"
              disabled={busy || !active}
              onClick={() => {
                if (value.nextOffset !== undefined) {
                  void load(value.nextOffset);
                }
              }}
            >
              {t(($) => $.common.more)}
            </Button>
          )}
        </aside>
      </div>
    </div>
  );
}

function CommitMessageView({
  deviceId,
  workspaceId,
  repoId,
  commit,
  active,
  discovery,
  resource,
}: Pick<Props, "deviceId" | "workspaceId" | "repoId" | "active" | "discovery" | "resource"> & {
  commit: Commit;
}): ReactElement {
  const displayState = useDeviceDisplayStates();
  const { t, i18n } = useTranslation();
  const mobile = useMobile();
  const [message, setMessage] = useState<string>();

  const { error } = useRepoRead(repoId, discovery, {
    enabled: active && message === undefined,
    dependencies: [deviceId, workspaceId, repoId, commit.oid],
    resource,
    read: ({ signal }) =>
      rpc(deviceId, "git.commitMessage", { workspaceId, repoId, commitOid: commit.oid }, signal),
    receive: (result) => {
      setMessage(result.message);
    },
  });

  let content: ReactElement;

  if (error) {
    content = (
      <div role="alert" className="break-words text-destructive">
        <ErrorNotice error={error} />
      </div>
    );
  } else if (message !== undefined) {
    content = <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{message}</p>;
  } else {
    content = (
      <p role="status" className="text-muted-foreground">
        {active ? t(($) => $.common.reading) : t(($) => $.common[displayState(deviceId).text])}
      </p>
    );
  }

  return (
    <div className="border-b border-border p-3 text-xs">
      <p className="break-words text-muted-foreground">
        {commit.author} · {new Date(commit.time).toLocaleString(i18n.resolvedLanguage)}
      </p>
      <p className="mt-1 break-all font-mono text-[11px] text-muted-foreground">{commit.oid}</p>
      {mobile ? (
        <div className="mt-3 text-sm">{content}</div>
      ) : (
        <Dialog>
          <DialogTrigger render={<Button variant="ghost" className="mt-1" />}>
            {t(($) => $.git.fullCommitMessage)}
          </DialogTrigger>
          {!!error && <div className="mt-1">{content}</div>}
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t(($) => $.git.fullCommitMessage)}</DialogTitle>
            </DialogHeader>
            <div tabIndex={0} className="scroll-area min-h-0 overflow-auto p-5 text-sm">
              {content}
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
