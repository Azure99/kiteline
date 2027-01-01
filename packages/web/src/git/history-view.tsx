import { ErrorNotice } from "../components/error-notice";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
  createContext,
  memo,
  useContext,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type Ref,
  type RefObject,
  type ReactElement,
} from "react";
import { GitBranch, MoreHorizontal } from "lucide-react";
import type { Branch, Commit } from "@kiteline/shared/protocol";
import { Tooltip } from "@base-ui/react/tooltip";
import { Button } from "../components/ui/button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../components/ui/menu";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "../components/ui/context-menu";
import { rpc } from "../lib/api";
import { useRepoRead, type RepoReadPrerequisite } from "./use-repos";
import type { ActiveDiff, DiffOpenOptions, DiffTarget } from "../workspace/pages";
import { ReviewFiles } from "./view-header";
import { comparisonTarget } from "./comparison-target";
import { shortOidLength } from "./diff-source-label";
import { PageFooter } from "./page-footer";
import { HistoryPages, type HistoryPage } from "./history-pages";
import { reuseGitRows } from "./reuse-rows";

export interface HistoryViewHandle {
  refresh(): void;
}

interface Props {
  ref?: Ref<HistoryViewHandle>;
  deviceId: string;
  workspaceId: string;
  repoId: string;
  active: boolean;
  headOid?: string | null;
  branches: Branch[];
  activeDiff?: ActiveDiff;
  onTarget(target: DiffTarget, options?: DiffOpenOptions): void;
  onBranch?(oid: string): void;
  discovery: RepoReadPrerequisite;
  resource: object;
}

type HistoryAccess = Pick<Props, "active" | "onBranch">;

// Only mounted popups need to react when the panel closes or a write starts.
const HistoryAccessContext = createContext<HistoryAccess>({ active: false });

type RowProps = Omit<Props, "ref" | "activeDiff" | "onTarget" | keyof HistoryAccess>;

type CommitTarget = Extract<DiffTarget, { side: "commit" }>;

interface Comparison {
  base: { oid: string };
  tip?: { oid: string };
}

interface RowHandlers {
  onTarget: Props["onTarget"];
  onToggle(target: CommitTarget, event: MouseEvent<HTMLButtonElement>): void;
}

interface CommitRow {
  commit: Commit;
  lane: number;
  lines: { top: number; bottom: number; incoming: boolean }[];
}

function historyRows(commits: Commit[]): CommitRow[] {
  let lanes: string[] = [];

  return commits.map((commit) => {
    const incoming = lanes.includes(commit.oid);

    if (!incoming) {
      lanes.push(commit.oid);
    }

    const lane = lanes.indexOf(commit.oid);
    const next = lanes.slice();

    next.splice(lane, 1, ...commit.parents.filter((oid) => !next.includes(oid)));
    const lines: CommitRow["lines"] = [];

    for (const [top, oid] of lanes.entries()) {
      if (oid !== commit.oid) {
        lines.push({ top, bottom: next.indexOf(oid), incoming: true });
      } else {
        for (const parent of commit.parents) {
          lines.push({ top, bottom: next.indexOf(parent), incoming });
        }

        if (!commit.parents.length && incoming) {
          lines.push({ top, bottom: -1, incoming });
        }
      }
    }

    lanes = next;

    return { commit, lane, lines };
  });
}

function CommitGraph({ row, head }: { row: CommitRow; head: boolean }): ReactElement {
  const spacing = 10;
  const left = (lane: number): number => lane * spacing + spacing;
  const rightmost = Math.max(row.lane, ...row.lines.map((line) => Math.max(line.top, line.bottom)));

  return (
    <svg
      aria-hidden
      className="h-full max-w-16 shrink-0 text-primary"
      width={left(rightmost) + spacing}
    >
      {row.lines.map((line) => (
        <g key={line.top + ":" + line.bottom} stroke="currentColor" strokeWidth={1.5}>
          {line.incoming && <line x1={left(line.top)} x2={left(line.top)} y1="0%" y2="50%" />}
          {line.bottom >= 0 && (
            <line x1={left(line.top)} x2={left(line.bottom)} y1="50%" y2="100%" />
          )}
        </g>
      ))}
      <circle
        cx={left(row.lane)}
        cy="50%"
        r={head ? 4 : 2}
        fill={head ? "var(--background)" : "currentColor"}
        stroke="currentColor"
        strokeWidth={1.5}
      />
    </svg>
  );
}

function relativeTime(time: string, format: Intl.RelativeTimeFormat): string {
  const minutes = Math.round((Date.parse(time) - Date.now()) / 60_000);
  const hours = Math.round(minutes / 60);

  if (minutes === 0) {
    return format.format(0, "second");
  }

  if (Math.abs(minutes) < 60) {
    return format.format(minutes, "minute");
  }

  if (Math.abs(hours) < 24) {
    return format.format(hours, "hour");
  }

  return format.format(Math.round(hours / 24), "day");
}

export function HistoryView({ ref, ...props }: Props): ReactElement {
  const { t, i18n } = useTranslation();
  const { activeDiff, onTarget, active, onBranch, ...rowProps }: Props = props;

  const access: HistoryAccess = useMemo(
    (): HistoryAccess => ({ active, onBranch }),
    [active, onBranch],
  );

  const { deviceId, workspaceId, repoId, headOid }: Props = props;
  const [shown, setShown] = useState<HistoryPage>();
  const [pages] = useState(() => new HistoryPages(deviceId, workspaceId, repoId));
  const [collapsed, setCollapsed] = useState<string>();
  const [comparison, setComparison] = useState<Comparison>();
  const scroll = useRef<HTMLDivElement>(null);
  const clicked = useRef<{ button: HTMLButtonElement; top: number }>(undefined);
  const value = shown?.value;
  const offset = shown?.offset ?? 0;
  const current = activeDiff?.target.side === "commit" ? activeDiff.target.commitOid : undefined;
  const expandedOid = current === collapsed ? undefined : current;
  const commits: Commit[] | undefined = value?.commits;
  const rows: CommitRow[] = useMemo((): CommitRow[] => historyRows(commits ?? []), [commits]);

  const format = new Intl.RelativeTimeFormat(i18n.resolvedLanguage, {
    style: "narrow",
    numeric: "auto",
  });

  useLayoutEffect(() => {
    if (collapsed && collapsed !== current) {
      setCollapsed(undefined);
    }

    const position = clicked.current;

    if (position && scroll.current) {
      scroll.current.scrollTop += position.button.getBoundingClientRect().top - position.top;
      clicked.current = undefined;
    }
  }, [current, collapsed]);

  const { busy, error, refresh } = useRepoRead(repoId, props.discovery, {
    enabled: active,
    dependencies: [deviceId, workspaceId, repoId, headOid],
    resource: props.resource,
    read: (io) => pages.read(io, headOid),
    receive: (page: HistoryPage): void => {
      page.value.commits = reuseGitRows({ previous: commits, received: page.value.commits });
      pages.receive(page);
      setShown(page);
    },
  });

  const pending = useRepoRead(repoId, props.discovery, {
    enabled: active && !!comparison,
    dependencies: [deviceId, workspaceId, repoId, comparison],
    resource: props.resource,
    read: ({ signal }) =>
      rpc(deviceId, "git.compare", { workspaceId, repoId, ...comparison }, signal),
    receive: (result) => {
      setComparison(undefined);

      const target = comparisonTarget(result, {
        mode: "direct",
        tipRef: comparison?.tip ? "HEAD" : undefined,
      });

      if (target) {
        onTarget(target);
      }
    },
  });

  useImperativeHandle(ref, () => ({
    refresh() {
      pages.first();
      void refresh();
    },
  }));

  const events: RowHandlers = {
    onTarget,
    onToggle(target, event) {
      setComparison(undefined);

      if (target.commitOid === expandedOid) {
        setCollapsed(expandedOid);

        return;
      }

      const button = event.currentTarget;

      clicked.current = { button, top: button.getBoundingClientRect().top };
      setCollapsed(undefined);
      onTarget(target, { focusContent: event.detail === 0 });
    },
  };

  const handlers = useRef(events);

  // Crossing a file boundary replaces onTarget, even when the commit rows stay the same.
  useLayoutEffect(() => {
    handlers.current = events;
  });

  return (
    <HistoryAccessContext value={access}>
      {!!error && (
        <div
          role="alert"
          className="max-h-24 overflow-auto px-3 py-1 text-xs break-words text-destructive"
        >
          {value && <p>{t(($) => $.git.historyStale)}</p>}
          <ErrorNotice error={error} />
        </div>
      )}
      {comparison && !!pending.error && <ErrorNotice error={pending.error} />}
      <div
        ref={scroll}
        className="scroll-area min-h-0 flex-1 overflow-auto scroll-pt-[var(--list-row-height)] [overflow-anchor:none]"
      >
        {rows.map((row) => {
          const { commit } = row;
          const expanded = commit.oid === expandedOid;

          return (
            <div key={commit.oid}>
              <HistoryRow
                {...rowProps}
                row={row}
                expanded={expanded}
                time={relativeTime(commit.time, format)}
                onCompare={setComparison}
                handlers={handlers}
              />
              {expanded && activeDiff && (
                <ReviewFiles diff={activeDiff} visible={active} onTarget={onTarget} />
              )}
            </div>
          );
        })}
        {!rows.length && !error && active && (
          <p role="status" className="p-3 text-sm text-muted-foreground">
            {busy ? t(($) => $.common.reading) : t(($) => $.git.noCommits)}
          </p>
        )}
        {!!(offset || value?.nextOffset !== undefined) && (
          <PageFooter
            summary={`${offset + 1}–${offset + rows.length}`}
            previousLabel={t(($) => $.git.previousHistory)}
            previousDisabled={!active || busy || offset === 0}
            onPrevious={() => {
              pages.previous();
              void refresh();
              scroll.current?.scrollTo(0, 0);
            }}
            nextLabel={t(($) => $.git.nextHistory)}
            nextDisabled={!active || busy || value?.nextOffset === undefined}
            onNext={() => {
              pages.next();
              void refresh();
              scroll.current?.scrollTo(0, 0);
            }}
          />
        )}
      </div>
    </HistoryAccessContext>
  );
}

const HistoryRow = memo(function HistoryRow({
  row,
  expanded,
  time,
  onCompare,
  handlers,
  ...props
}: RowProps & {
  row: CommitRow;
  expanded: boolean;
  time: string;
  onCompare(comparison: Comparison): void;
  handlers: RefObject<RowHandlers>;
}): ReactElement {
  const { t } = useTranslation();
  const { headOid }: RowProps = props;
  const { commit } = row;
  const branches = props.branches.filter((branch) => !branch.current && branch.oid === commit.oid);

  const target: CommitTarget = {
    side: "commit",
    commitOid: commit.oid,
    parentOid: commit.parents[0],
    commit,
  };

  const base = { oid: commit.oid };

  const items = (
    <>
      <MenuItem onClick={() => handlers.current.onTarget(target, { newTab: true })}>
        {t(($) => $.git.openHistoryTab)}
      </MenuItem>
      <MenuItem
        disabled={!headOid}
        onClick={() => headOid && onCompare({ base, tip: { oid: headOid } })}
      >
        {t(($) => $.git.fromHereToLatest)}
      </MenuItem>
      <MenuItem onClick={() => onCompare({ base })}>{t(($) => $.git.fromHereToWorktree)}</MenuItem>
      <BranchFromCommitItem commitOid={commit.oid} />
    </>
  );

  return (
    <div
      className={`list-row list-entry flex items-center bg-background text-xs ${expanded ? "sticky top-0 z-10 bg-primary-soft" : ""}`}
    >
      <ContextMenu>
        <Tooltip.Root>
          <Tooltip.Trigger
            render={
              <ContextMenuTrigger
                render={
                  <button
                    className="flex h-full min-w-0 flex-1 items-center gap-1 pr-1 text-left"
                    aria-expanded={expanded}
                    onClick={(event) => handlers.current.onToggle(target, event)}
                    onAuxClick={(event) => {
                      if (event.button === 1) {
                        handlers.current.onTarget(target, { newTab: true });
                      }
                    }}
                  >
                    <CommitGraph row={row} head={commit.oid === headOid} />
                    <span className="min-w-0 flex-1 truncate text-[13px]">
                      {commit.subject || commit.oid.slice(0, shortOidLength)}
                    </span>
                    {branches.length > 0 && (
                      <span className="max-w-[32%] truncate rounded border border-border px-1 text-[11px] text-muted-foreground">
                        {branches.map((branch) => branch.name).join(", ")}
                      </span>
                    )}
                    <time
                      dateTime={commit.time}
                      className="shrink-0 text-[11px] text-muted-foreground"
                    >
                      {time}
                    </time>
                  </button>
                }
              />
            }
          />
          <Tooltip.Portal>
            <Tooltip.Positioner side="left" sideOffset={8} className="z-50">
              <Tooltip.Popup className="max-h-[var(--available-height)] w-80 max-w-[var(--available-width)] overflow-auto rounded border border-border bg-background p-3 text-xs shadow-lg">
                <CommitDetails {...props} commit={commit} />
              </Tooltip.Popup>
            </Tooltip.Positioner>
          </Tooltip.Portal>
        </Tooltip.Root>
        <ContextMenuContent>{items}</ContextMenuContent>
      </ContextMenu>
      <Menu>
        <MenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon"
              className="list-actions"
              aria-label={t(($) => $.git.historyActions, { subject: commit.subject })}
            />
          }
        >
          <MoreHorizontal />
        </MenuTrigger>
        <MenuContent>{items}</MenuContent>
      </Menu>
    </div>
  );
});

function BranchFromCommitItem({ commitOid }: { commitOid: string }): ReactElement {
  const { t }: { t: TFunction } = useTranslation();
  const { active, onBranch }: HistoryAccess = useContext(HistoryAccessContext);

  return (
    <MenuItem disabled={!active || !onBranch} onClick={(): void => onBranch?.(commitOid)}>
      <GitBranch />
      {t(($) => $.git.branchFromCommit)}
    </MenuItem>
  );
}

function CommitDetails({
  deviceId,
  workspaceId,
  repoId,
  commit,
  discovery,
  resource,
}: RowProps & { commit: Commit }): ReactElement {
  const { t, i18n } = useTranslation();
  const { active }: HistoryAccess = useContext(HistoryAccessContext);
  const [message, setMessage] = useState<string>();

  const { error } = useRepoRead(repoId, discovery, {
    enabled: active,
    dependencies: [deviceId, workspaceId, repoId, commit.oid],
    resource,
    read: ({ signal }) =>
      rpc(deviceId, "git.commitMessage", { workspaceId, repoId, commitOid: commit.oid }, signal),
    receive: (result) => setMessage(result.message),
  });

  return (
    <>
      <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
        {message ?? commit.subject}
      </p>
      <p className="mt-2 break-words text-muted-foreground">
        {commit.author} · {new Date(commit.time).toLocaleString(i18n.resolvedLanguage)}
      </p>
      <p className="mt-1 break-all font-mono text-[11px] text-muted-foreground">{commit.oid}</p>
      {!!error && (
        <div role="alert">
          {t(($) => $.git.fullCommitMessage)} <ErrorNotice error={error} />
        </div>
      )}
    </>
  );
}
