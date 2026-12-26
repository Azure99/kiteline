import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import type { Device, SessionRow, Workspace } from "@kiteline/shared/protocol";
import { Button } from "../components/ui/button";
import { attachCommand, type CliShell } from "./commands";
import { CliCommand } from "./cli-command";
import { useDeviceDisplayStates } from "../devices/use-device-connection-status";
import { ErrorNotice } from "../components/error-notice";

export type CliSessionAvailability =
  | { status: "running" }
  | { status: "ended"; exitCode: number | null }
  | { status: "missing" };

export function RemoteAttach({
  deviceId,
  device,
  workspace,
  session,
  onSetup,
  shell,
  onShell,
  availability,
  readError,
}: {
  deviceId: string;
  device: Device | undefined;
  workspace: Workspace;
  session: SessionRow;
  onSetup(): void;
  shell: CliShell;
  onShell(shell: CliShell): void;
  availability?: CliSessionAvailability;
  readError?: unknown;
}): ReactElement {
  const { t } = useTranslation();
  const displayState = useDeviceDisplayStates();
  const command = attachCommand(deviceId, session.workspaceId, session.id, shell);
  let unavailable: string | undefined;

  if (availability?.status === "ended") {
    unavailable =
      availability.exitCode === null
        ? t(($) => $.terminal.ended)
        : t(($) => $.terminal.endedCode, { code: availability.exitCode });
  } else if (availability?.status === "missing") {
    unavailable = t(($) => $.terminal.cliSessionMissing);
  }

  return (
    <div className="space-y-4 overflow-auto p-5 text-sm">
      <div className="space-y-1 break-words">
        <p>
          {device
            ? `${device.name} · ${t(($) => $.common[displayState(device).text])}`
            : t(($) => $.shell.deviceMissing)}
        </p>
        <p>
          {workspace.name} / {session.name}
        </p>
      </div>
      {unavailable ? (
        <p role="status">{unavailable}</p>
      ) : (
        <>
          <p className="break-words">
            {t(($) => $.terminal.cliServer, { origin: location.origin })}
          </p>
          <label className="block space-y-1">
            <span className="block">{t(($) => $.terminal.cliShell)}</span>
            <select
              className="block min-h-11 w-full rounded border border-border bg-background px-3"
              value={shell}
              onChange={(event) => onShell(event.target.value as CliShell)}
            >
              <option value="unix">Linux / macOS</option>
              <option value="powershell">Windows (PowerShell)</option>
            </select>
          </label>
          <CliCommand command={command} label={t(($) => $.terminal.cliCommand)} />
          <p className="text-muted-foreground">{t(($) => $.terminal.detachHint)}</p>
        </>
      )}
      {!!readError && <ErrorNotice error={readError} />}
      <Button variant="outline" onClick={onSetup}>
        {t(($) => $.terminal.cliSetup)}
      </Button>
    </div>
  );
}
