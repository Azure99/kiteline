import { ErrorNotice } from "../components/error-notice";
import { useTranslation } from "react-i18next";
import { useState, type ReactElement } from "react";
import {
  ChevronDown,
  ChevronRight,
  GitBranch,
  Trash2,
  ArrowRightLeft,
  FolderGit2,
} from "lucide-react";
import type { Branch, RpcResult, Workspace } from "@kiteline/shared/protocol";
import { IconButton } from "../components/icon-button";
import { Button } from "../components/ui/button";
import { useRevisionGuard } from "../lib/activation";
import { rpc } from "../lib/api";
import { currentPath, type WorkspaceTarget } from "../lib/navigation";
import { useWorkspaceChanges } from "../lib/use-workspace-refresh";
import { useRepoRead, type RepoReadPrerequisite } from "./use-repos";
import type { GitActions, GitWriteTarget } from "./actions";
import { switchBranch } from "./branch-switch";
import { reuseGitRows } from "./reuse-rows";

export function useBranches({
  deviceId,
  workspaceId,
  repoId,
  active,
  discovery,
  resource,
}: {
  deviceId: string;
  workspaceId: string;
  repoId: string;
  active: boolean;
  discovery: RepoReadPrerequisite;
  resource: object;
}): { items: Branch[]; busy: boolean; error: unknown; refresh(): Promise<void> } {
  const [items, setItems] = useState<Branch[]>([]);

  const { busy, error, handle } = useRepoRead(repoId, discovery, {
    enabled: active,
    dependencies: [deviceId, workspaceId, repoId],
    resource,
    read: ({ signal }) => rpc(deviceId, "git.branches", { workspaceId, repoId }, signal),
    receive: ({ branches }: RpcResult<"git.branches">): void => {
      setItems((previous: Branch[]): Branch[] => reuseGitRows({ previous, received: branches }));
    },
  });

  useWorkspaceChanges({ deviceId, workspaceId, repoId, active, handle });

  return { items, busy, error, refresh: handle.refresh };
}

export function BranchesView({
  branches,
  target,
  rootPath,
  workspaces,
  onOpenWorkspace,
  active,
  actions,
  programWarning,
}: {
  branches: ReturnType<typeof useBranches>;
  target: GitWriteTarget;
  rootPath: string;
  workspaces: readonly Workspace[];
  onOpenWorkspace(target: WorkspaceTarget, origin: string): void;
  active: boolean;
  actions: GitActions;
  programWarning?: string;
}): ReactElement {
  const { t } = useTranslation();

  const [expanded, setExpanded] = useState<{ name: string; byTouch: boolean }>();
  const { items, busy, error } = branches;
  const disabled = !active || !!actions.pending(target);

  function emptyBranchMessage(): string {
    if (busy) {
      return t(($) => $.common.reading);
    }

    return error ? "" : t(($) => $.git.noBranches);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {!!error && (
        <div role="alert" className="px-4 py-2 text-xs text-destructive">
          <ErrorNotice error={error} />
        </div>
      )}
      <div className="scroll-area min-h-0 flex-1 overflow-auto">
        {items.map((branch) => {
          const open: boolean = expanded?.name === branch.name;

          return (
            <div key={branch.name}>
              <div
                className="list-row list-entry branch-row flex items-center gap-1 px-2"
                data-touch-open={(open && expanded?.byTouch) || undefined}
              >
                <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
                <button
                  className="flex h-full min-w-0 flex-1 items-center gap-1 text-left text-xs"
                  title={[branch.name, branch.oid, branch.worktreePath].filter(Boolean).join(" · ")}
                  aria-expanded={open}
                  onClick={({ nativeEvent }) => {
                    if (open) {
                      setExpanded(undefined);

                      return;
                    }

                    const byTouch: boolean =
                      nativeEvent instanceof PointerEvent && nativeEvent.pointerType === "touch";

                    setExpanded({ name: branch.name, byTouch });
                  }}
                >
                  <span className="min-w-0 truncate">{branch.name}</span>
                  {branch.worktreePath && !branch.current && (
                    <FolderGit2
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-label={t(($) => $.git.worktree)}
                    />
                  )}
                  {open ? (
                    <ChevronDown className="ml-auto size-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="ml-auto size-3.5 shrink-0 text-muted-foreground" />
                  )}
                </button>
                {branch.current && (
                  <span className="text-xs text-primary">{t(($) => $.git.current)}</span>
                )}
                {!branch.current && (
                  <BranchActions
                    branch={branch}
                    target={target}
                    disabled={disabled || !!branch.worktreePath}
                    actions={actions}
                    programWarning={programWarning}
                  />
                )}
              </div>
              {open && (
                <div className="bg-muted px-8 py-2 text-xs">
                  <p className="break-all">{branch.name}</p>
                  <p className="mt-1 break-all font-mono text-[11px] text-muted-foreground">
                    {branch.oid}
                  </p>
                  {branch.worktreePath && (
                    <p className="mt-1 break-all text-muted-foreground">
                      {t(($) => $.git.worktree)} · {branch.worktreePath}
                    </p>
                  )}
                  <WorktreeWorkspaceAction
                    key={branch.worktreePath}
                    deviceId={target.deviceId}
                    rootPath={rootPath}
                    worktreePath={branch.worktreePath}
                    workspaces={workspaces}
                    onOpenWorkspace={onOpenWorkspace}
                    disabled={!active}
                  />
                </div>
              )}
            </div>
          );
        })}
        {!items.length && (
          <p role="status" className="p-4 text-sm text-muted-foreground">
            {emptyBranchMessage()}
          </p>
        )}
      </div>
    </div>
  );
}

function BranchActions({
  branch,
  target,
  disabled,
  actions,
  programWarning,
}: {
  branch: Branch;
  target: GitWriteTarget;
  disabled: boolean;
  actions: GitActions;
  programWarning?: string;
}): ReactElement {
  const { t } = useTranslation();

  // Record presses on the empty space too. A touch can reveal a button and click
  // it after a previous press on that button ended outside the row.
  const guard: ReturnType<typeof useRevisionGuard> = useRevisionGuard(branch.oid);

  function confirmAndDeleteBranch(): void {
    if (window.confirm(t(($) => $.git.deleteBranchConfirm, { name: branch.name }))) {
      void actions.run(target, "git.branch.delete", { name: branch.name, refOid: branch.oid });
    }
  }

  return (
    <div
      className="branch-actions flex h-full shrink-0 can-hover:gap-1.5"
      onPointerDownCapture={guard.onPointerDownCapture}
    >
      <IconButton
        {...guard}
        label={t(($) => $.git.switchNamed, { name: branch.name })}
        disabled={disabled}
        onClick={() => void switchBranch({ actions, target, branch, t, programWarning })}
      >
        <ArrowRightLeft />
      </IconButton>
      <IconButton
        {...guard}
        label={t(($) => $.git.deleteBranchNamed, { name: branch.name })}
        disabled={disabled}
        onClick={confirmAndDeleteBranch}
      >
        <Trash2 />
      </IconButton>
    </div>
  );
}

export function WorktreeWorkspaceAction({
  deviceId,
  rootPath,
  worktreePath,
  workspaces,
  onOpenWorkspace,
  disabled,
}: {
  deviceId: string;
  rootPath: string;
  worktreePath?: string;
  workspaces: readonly Workspace[];
  onOpenWorkspace(target: WorkspaceTarget, origin: string): void;
  disabled: boolean;
}): ReactElement | null {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();

  if (!worktreePath || worktreePath === rootPath) {
    return null;
  }

  const registeredWorkspace = workspaces.find((workspace) => workspace.path === worktreePath);

  async function open(absolutePath: string): Promise<void> {
    if (disabled || busy) {
      return;
    }

    const origin = currentPath();

    setBusy(true);
    setError(undefined);
    try {
      const workspace =
        registeredWorkspace ?? (await rpc(deviceId, "workspaces.add", { absolutePath }));

      onOpenWorkspace({ deviceId, workspaceId: workspace.id }, origin);
    } catch (error) {
      setError(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-2 space-y-2">
      <Button variant="outline" disabled={disabled || busy} onClick={() => void open(worktreePath)}>
        {busy && t(($) => $.common.processing)}
        {!busy && registeredWorkspace && t(($) => $.common.open)}
        {!busy && !registeredWorkspace && t(($) => $.git.addWorktreeWorkspace)}
      </Button>
      {!!error && (
        <div role="alert" className="text-destructive">
          <ErrorNotice error={error} />
        </div>
      )}
    </div>
  );
}
