import { useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import type { Device, SessionRow, Workspace } from "@kiteline/shared/protocol";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { CliSetupDialog } from "./cli-setup-dialog";
import { RemoteAttach, type CliSessionAvailability } from "./remote-attach";
import type { CliTarget } from "./commands";
import type { DeviceSessions } from "../devices/workspace-status";
import { useDeviceDisplayStates } from "../devices/use-device-connection-status";
import { ApiError, rpc } from "../lib/api";
import { useRead } from "../lib/use-read";

export interface CliAttachTarget {
  deviceId: string;
  workspace: Workspace;
  session: SessionRow;
}
export function CliDialog({
  devices,
  deviceSessions,
  target,
  onClose,
}: {
  devices: Device[];
  deviceSessions?: DeviceSessions;
  target?: CliAttachTarget;
  onClose(): void;
}): ReactElement {
  const { t } = useTranslation();
  const [step, setStep] = useState<"attach" | "setup">(target ? "attach" : "setup");
  const [platform, setPlatform] = useState<CliTarget>("linux-amd64");
  const [availability, setAvailability] = useState<CliSessionAvailability>();
  const displayState = useDeviceDisplayStates();
  const device = devices.find((entry) => entry.id === target?.deviceId);

  const current = deviceSessions?.sessions.find(
    (session) =>
      session.id === target?.session.id && session.workspaceId === target.session.workspaceId,
  );

  const observation = useRead<CliSessionAvailability | undefined>({
    enabled:
      !!target &&
      !!device &&
      step === "attach" &&
      displayState(device).operable &&
      (!availability || availability.status === "running"),
    dependencies: [
      target?.deviceId,
      target?.session.workspaceId,
      target?.session.id,
      device?.lastSeenAt,
      current?.state,
      current?.webStatus,
      // An unavailable recorder can be followed by a confirmed end with cleanup still pending.
      current?.webStatus === "unavailable" ? current.revision : undefined,
    ],
    read: async ({ signal }) => {
      if (!target) {
        return;
      }

      try {
        const result = await rpc(
          target.deviceId,
          "sessions.snapshot",
          { workspaceId: target.session.workspaceId, sessionId: target.session.id, tail: 0 },
          signal,
        );

        return result.reason === "ended"
          ? { status: "ended", exitCode: result.exitCode }
          : { status: "running" };
      } catch (error) {
        if (error instanceof ApiError && error.code === "not_found") {
          return { status: "missing" };
        }

        throw error;
      }
    },
    receive(value) {
      setAvailability(value);
    },
  });

  const attach = () => setStep("attach");

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (open) {
          return;
        }

        if (target && step === "setup") {
          attach();
        } else {
          onClose();
        }
      }}
    >
      {step === "setup" ? (
        <CliSetupDialog
          devices={devices}
          target={platform}
          onTarget={setPlatform}
          returnTo={target ? { name: target.session.name, onReturn: attach } : undefined}
        />
      ) : (
        target && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t(($) => $.terminal.cliAttach)}</DialogTitle>
            </DialogHeader>
            <RemoteAttach
              {...target}
              availability={availability}
              readError={observation.error}
              device={device}
              shell={platform === "windows-amd64" ? "powershell" : "unix"}
              onShell={(shell) =>
                setPlatform((old: CliTarget): CliTarget => {
                  if (shell === "powershell") {
                    return "windows-amd64";
                  }

                  return old === "windows-amd64" ? "linux-amd64" : old;
                })
              }
              onSetup={() => setStep("setup")}
            />
          </DialogContent>
        )
      )}
    </Dialog>
  );
}
