import { programWarningConfirmation } from "./program-warning";
import { ErrorNotice } from "../components/error-notice";
import { useTranslation } from "react-i18next";
import { useState, type ReactElement } from "react";
import { ArrowDown, ArrowUp, MoreHorizontal, RefreshCw } from "lucide-react";
import type { GitRemotes, HeadIdentity } from "@kiteline/shared/protocol";
import { Button } from "../components/ui/button";
import { IconButton } from "../components/icon-button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../components/ui/menu";
import { rpc } from "../lib/api";
import { useWorkspaceChanges } from "../lib/use-workspace-refresh";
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

  const [value, setValue] = useState<GitRemotes>();
  const activity = useGitActivity(actions, target);
  const { deviceId, workspaceId, repoId } = target;

  const {
    error,
    handle,
    refresh: load,
  } = useRepoRead(repoId, discovery, {
    enabled: active,
    dependencies: [deviceId, workspaceId, repoId],
    resource: activity,
    read: ({ signal }) => rpc(deviceId, "git.remotes", { workspaceId, repoId }, signal),
    receive: (result) => {
      setValue(result);
    },
  });

  useWorkspaceChanges({ deviceId, workspaceId, repoId, active, handle });
  const disabled = !active || !!activity.request;

  const pullLabel = value?.upstream
    ? t(($) => $.git.pullTarget, { target: value.upstream })
    : t(($) => $.git.pullConfigured);

  let pushLabel: string;

  if (value?.pushTarget) {
    pushLabel = t(($) => $.git.pushTarget, { target: value.pushTarget });
  } else if (value?.defaultPushRemote) {
    pushLabel = t(($) => $.git.pushConfiguredRemote, { remote: value.defaultPushRemote });
  } else {
    pushLabel = t(($) => $.git.pushConfigured);
  }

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

  return (
    <div className="flex shrink-0 items-center">
      <Menu>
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
          {!!error && (
            <div role="alert" className="max-w-64 p-2 text-xs text-destructive">
              <ErrorNotice error={error} />
            </div>
          )}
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
          <MenuItem onClick={() => void actions.run(target, "git.fetch", {})}>
            {t(($) => $.git.fetchConfigured)}
          </MenuItem>
          {value?.remotes.map((entry) => (
            <MenuItem
              key={entry.name}
              onClick={() => void actions.run(target, "git.fetch", { remote: entry.name })}
              title={entry.fetchUrls.join("\n")}
            >
              {t(($) => $.git.fetch)} · {entry.name}
            </MenuItem>
          ))}
          <MenuItem onClick={() => void load()}>
            <RefreshCw />
            {t(($) => $.git.refreshRemotes)}
          </MenuItem>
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
