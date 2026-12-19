import { useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Download } from "lucide-react";
import type { Device } from "@kiteline/shared/protocol";
import { Button } from "../components/ui/button";
import type { DeviceDisplayState } from "./device-display-state";
import { UpgradeDialog } from "./upgrade-dialog";
import { useDeviceDisplayStates } from "./use-device-connection-status";

export function AgentReleaseNotice({
  device,
  showOffline = true,
}: {
  device: Device;
  showOffline?: boolean;
}): ReactNode {
  const { t, i18n } = useTranslation();
  const state: DeviceDisplayState = useDeviceDisplayStates()(device);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);

  const release: Device["release"] =
    state.status === "versionMismatch" ? device.release : undefined;

  let notice: ReactNode = null;

  if (release) {
    notice = (
      <div
        role="alert"
        className="flex h-28 shrink-0 flex-col items-start justify-center gap-2 border-b border-border bg-warning-soft px-4 py-2 text-sm sm:h-16 sm:flex-row sm:items-center"
      >
        <div
          className="w-full min-w-0 text-xs sm:w-auto sm:flex-1"
          title={t(($) => $.devices.versionObserved, {
            time: new Date(release.observedAt).toLocaleString(i18n.resolvedLanguage),
          })}
        >
          <p className="flex gap-1 font-medium">
            <span className="min-w-0 truncate" title={device.name}>
              {device.name}
            </span>
            <span className="shrink-0">· {t(($) => $.common[state.text])}</span>
          </p>
          <p className="break-words">
            {t(($) => $.devices.releaseVersions, {
              agent: release.agentVersion ?? t(($) => $.devices.versionUnknown),
              server: release.serverVersion,
            })}
          </p>
        </div>
        <Button ref={trigger} variant="outline" onClick={() => setOpen(true)}>
          <Download />
          {t(($) => $.devices.upgradeAgent)}
        </Button>
      </div>
    );
  } else if (showOffline && state.status === "offline") {
    notice = <DeviceOfflineNotice device={device} />;
  }

  return (
    <>
      {notice}
      {open && (
        <UpgradeDialog
          deviceName={device.name}
          initialPlatform={device.environment?.os}
          trigger={trigger}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

export function DeviceOfflineNotice({ device }: { device: Device }): ReactNode {
  const { t } = useTranslation();
  const state: DeviceDisplayState = useDeviceDisplayStates()(device);

  if (state.status === "online" || state.status === "versionMismatch") {
    return null;
  }

  return (
    <div
      role="status"
      className="shrink-0 space-y-1 border-b border-border bg-warning-soft px-4 py-2 text-xs text-foreground"
    >
      <p className="flex gap-1 font-medium">
        <span className="min-w-0 truncate" title={device.name}>
          {device.name}
        </span>
        <span className="shrink-0">· {t(($) => $.common[state.text])}</span>
      </p>
      {state.status === "offline" && (
        <p className="break-words">{t(($) => $.devices.offlineHint)}</p>
      )}
    </div>
  );
}
