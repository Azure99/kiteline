import { ErrorDetails, ErrorNotice } from "../components/error-notice";
import { useTranslation } from "react-i18next";
import { useEffect, useRef, useState, type FormEvent, type ReactElement } from "react";
import { limits, type Device, type Workspace } from "@kiteline/shared/protocol";
import { ApiError, api, rpc } from "../lib/api";
import { workspacePath } from "../lib/navigation";
import { UninstallInstructions } from "./uninstall-instructions";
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

export type DeviceAction =
  | { type: "rename" | "delete"; device: Device }
  | { type: "workspace-rename" | "workspace-remove"; device: Device; workspace: Workspace };

export interface DeviceActions {
  navigate(path: string, options?: { keyboard?: boolean }): void;
  addWorkspace(device: Device): void;
  openAction(action: DeviceAction): void;
  openPort(deviceId: string): void;
}

export function DeviceActionDialog({
  action,
  onClose,
  onNavigate,
}: {
  action: DeviceAction;
  onClose: () => void;
  onNavigate: (path: string) => void;
}): ReactElement {
  const { t } = useTranslation();

  const renaming = action.type === "rename" || action.type === "workspace-rename";
  const target = "workspace" in action ? action.workspace : action.device;
  const [name, setName] = useState(target.name);
  const [busy, setBusy] = useState(false);
  const [deleted, setDeleted] = useState(false);
  const [error, setError] = useState<unknown>();

  const workspaceBusy =
    action.type === "workspace-remove" && error instanceof ApiError && error.code === "busy";

  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;

    return () => {
      mounted.current = false;
    };
  }, []);

  const title = {
    rename: t(($) => $.devices.renameDevice),
    delete: t(($) => $.devices.deleteDevice),
    "workspace-rename": t(($) => $.devices.renameWorkspace),
    "workspace-remove": t(($) => $.devices.removeWorkspace),
  }[action.type];

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      if (action.type === "rename") {
        await api(`/api/devices/${action.device.id}`, {
          method: "PATCH",
          body: JSON.stringify({ name }),
        });
      } else if (action.type === "delete") {
        await api(`/api/devices/${action.device.id}`, { method: "DELETE" });
      } else if (action.type === "workspace-rename") {
        await rpc(action.device.id, "workspaces.rename", {
          workspaceId: action.workspace.id,
          name,
        });
      } else if (action.type === "workspace-remove") {
        await rpc(action.device.id, "workspaces.remove", { workspaceId: action.workspace.id });
      }

      if (mounted.current) {
        if (action.type === "delete") {
          setDeleted(true);
        } else {
          onClose();
        }
      }
    } catch (error) {
      setError(error);
    } finally {
      setBusy(false);
    }
  }

  function submitLabel(): string {
    if (busy) {
      return t(($) => $.common.processing);
    }

    if (renaming) {
      return t(($) => $.common.save);
    }

    return action.type === "delete" ? t(($) => $.common.delete) : t(($) => $.devices.remove);
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) {
          onClose();
        }
      }}
    >
      <DialogContent>
        {deleted ? (
          <>
            <DialogHeader>
              <DialogTitle>{t(($) => $.devices.deviceDeleted)}</DialogTitle>
            </DialogHeader>
            <div className="space-y-4 overflow-auto p-5">
              <p className="break-words font-medium">{action.device.name}</p>
              <UninstallInstructions
                initialPlatform={action.device.environment?.os}
                release={action.device.release}
              />
            </div>
            <DialogFooter>
              <Button onClick={onClose}>{t(($) => $.common.close)}</Button>
            </DialogFooter>
          </>
        ) : (
          <form className="flex min-h-0 flex-col" onSubmit={(event) => void submit(event)}>
            <DialogHeader>
              <DialogTitle>{title}</DialogTitle>
            </DialogHeader>
            <div className="space-y-3 overflow-auto p-5">
              {"workspace" in action && (
                <p className="break-all text-xs text-muted-foreground">
                  {action.device.name} / {action.workspace.name}
                  <br />
                  {action.workspace.path}
                </p>
              )}
              {renaming ? (
                <label className="block space-y-2">
                  <span className="block">{t(($) => $.common.name)}</span>
                  <Input
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    required
                    maxLength={limits.nameLength}
                    autoFocus
                  />
                </label>
              ) : (
                <>
                  {action.type === "delete" && (
                    <>
                      <p className="break-all font-medium">{target.name}</p>
                      <p className="break-all text-xs text-muted-foreground">
                        {t(($) => $.devices.deviceIdentity, { id: action.device.id })}
                      </p>
                    </>
                  )}
                  <p className="text-sm text-muted-foreground">
                    {action.type === "delete"
                      ? t(($) => $.devices.deleteHint)
                      : t(($) => $.devices.removeHint)}
                  </p>
                </>
              )}
              {!!error && (
                <div role="alert" className="text-sm text-destructive">
                  {workspaceBusy ? (
                    <>
                      {t(($) => $.devices.removeWorkspaceBusy)}
                      <ErrorDetails error={error} />
                    </>
                  ) : (
                    <ErrorNotice error={error} />
                  )}
                </div>
              )}
            </div>
            <DialogFooter>
              <DialogClose disabled={busy} render={<Button variant="outline" />}>
                {t(($) => $.common.cancel)}
              </DialogClose>
              {workspaceBusy && (
                <Button
                  variant="outline"
                  onClick={() => {
                    onClose();
                    onNavigate(workspacePath(action.device.id, action.workspace.id, "terminal"));
                  }}
                >
                  {t(($) => $.devices.openWorkspaceTerminals)}
                </Button>
              )}
              <Button type="submit" variant={renaming ? "default" : "destructive"} disabled={busy}>
                {submitLabel()}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
