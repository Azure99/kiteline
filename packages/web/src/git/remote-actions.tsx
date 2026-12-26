import { programWarningConfirmation } from "./program-warning";
import { ErrorNotice } from "../components/error-notice";
import { useTranslation } from "react-i18next";
import { useState, type ReactElement, type ReactNode } from "react";
import { ArrowDown, ArrowUp, MoreHorizontal } from "lucide-react";
import type { HeadIdentity } from "@kiteline/shared/protocol";
import { Button } from "../components/ui/button";
import { IconButton } from "../components/icon-button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../components/ui/menu";
import { rpc } from "../lib/api";
import { useRepoRead, type RepoReadPrerequisite } from "./use-repos";
import { useMobile } from "../lib/use-mobile";
import { type GitActions, type GitTarget, useGitActivity } from "./actions";

export function RemoteActions({
  target,
  actions,
  active,
  head,
  discovery,
  programWarning,
}: {
  target: GitTarget;
  actions: GitActions;
  active: boolean;
  head?: HeadIdentity;
  discovery: RepoReadPrerequisite;
  programWarning?: string;
}): ReactElement {
  const { t } = useTranslation();
  const mobile = useMobile();

  const [open, setOpen] = useState(false);
  const [remotes, setRemotes] = useState<string[]>([]);
  const activity = useGitActivity(actions, target);
  const disabled = !active || !!activity.request;
  const { deviceId, workspaceId, repoId } = target;

  const { busy, valid, error } = useRepoRead(repoId, discovery, {
    enabled: open && !disabled,
    dependencies: [deviceId, workspaceId, repoId],
    resource: activity,
    read: ({ signal }) => rpc(deviceId, "git.remotes", { workspaceId, repoId }, signal),
    receive: (result) => setRemotes(result.remotes),
  });

  const pullLabel = t(($) => $.git.pullConfigured);
  const pushLabel = t(($) => $.git.pushConfigured);

  const pull = (): void => {
    if (!head) {
      return;
    }

    if (programWarning) {
      const confirmation = programWarningConfirmation(
        t,
        t(($) => $.git.pullConfirm),
        programWarning,
      );

      if (!window.confirm(confirmation)) {
        return;
      }
    }

    void actions.run(target, "git.pull", { expectedHead: head });
  };

  const push = () => {
    if (head) {
      void actions.run(target, "git.push", { expectedHead: head });
    }
  };

  const menuLabel = t(($) => $.git.remoteActions);
  let remoteChoices: ReactNode = null;

  if (busy) {
    remoteChoices = (
      <div role="status" className="p-2 text-xs text-muted-foreground">
        {t(($) => $.common.reading)}
      </div>
    );
  } else if (error) {
    remoteChoices = (
      <div role="alert" className="max-w-64 p-2 text-xs text-destructive">
        <ErrorNotice error={error} />
      </div>
    );
  } else if (valid) {
    remoteChoices = remotes.map((remote) => (
      <MenuItem
        key={remote}
        disabled={disabled}
        onClick={() => void actions.run(target, "git.fetch", { remote })}
      >
        {t(($) => $.git.fetch)} · {remote}
      </MenuItem>
    ));
  }

  return (
    <div className="flex shrink-0 items-center">
      <Menu open={open} onOpenChange={setOpen}>
        <MenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon"
              aria-label={menuLabel}
              title={menuLabel}
              disabled={disabled}
              focusableWhenDisabled
            />
          }
        >
          <MoreHorizontal />
        </MenuTrigger>
        <MenuContent>
          {mobile && (
            <>
              <MenuItem disabled={disabled || !head} onClick={pull}>
                <ArrowDown />
                {pullLabel}
              </MenuItem>
              <MenuItem disabled={disabled || !head} onClick={push}>
                <ArrowUp />
                {pushLabel}
              </MenuItem>
            </>
          )}
          <MenuItem disabled={disabled} onClick={() => void actions.run(target, "git.fetch", {})}>
            {t(($) => $.git.fetchConfigured)}
          </MenuItem>
          {remoteChoices}
        </MenuContent>
      </Menu>
      {!mobile && (
        <>
          <IconButton
            label={pullLabel}
            disabled={disabled || !head}
            focusableWhenDisabled
            onClick={pull}
          >
            <ArrowDown />
          </IconButton>
          <IconButton
            label={pushLabel}
            disabled={disabled || !head}
            focusableWhenDisabled
            onClick={push}
          >
            <ArrowUp />
          </IconButton>
        </>
      )}
    </div>
  );
}
