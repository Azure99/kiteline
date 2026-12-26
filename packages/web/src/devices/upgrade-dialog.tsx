import { agentTargets, packageNames } from "@kiteline/shared/artifacts";
import { useRead } from "../lib/use-read";
import { useState, type RefObject, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Check, Copy, RefreshCw } from "lucide-react";
import { api } from "../lib/api";
import { useCopyFeedback } from "../lib/use-copy-feedback";
import { useBrowserConnection } from "./use-device-connection-status";
import { ErrorNotice } from "../components/error-notice";
import { Button } from "../components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { AgentPlatformChoice, type AgentPlatform } from "./agent-platform";

interface Upgrade {
  version: string;
  commands: Record<AgentPlatform, string>;
}

const commandStyle = "block whitespace-pre-wrap break-all rounded bg-muted p-3 text-xs";

const services = {
  linux: {
    manager: "systemd",
    stop: "sudo systemctl stop kiteline-agent",
    start: "sudo systemctl start kiteline-agent",
  },
  macos: {
    manager: "launchd",
    stop: "sudo launchctl bootout system /Library/LaunchDaemons/com.kiteline.agent.plist",
    start: "sudo launchctl bootstrap system /Library/LaunchDaemons/com.kiteline.agent.plist",
  },
  windows: {
    manager: "WinSW",
    stop: String.raw`& 'C:\Users\PROJECT_USER\kiteline-service\kiteline-agent.exe' stopwait`,
    start: String.raw`& 'C:\Users\PROJECT_USER\kiteline-service\kiteline-agent.exe' start`,
  },
};

const portableEntry = {
  linux: "./bin/kiteline-agent",
  macos: "./bin/kiteline-agent",
  windows: String.raw`powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\bin\kiteline-agent.ps1`,
};

function UpgradeCommand({
  platform,
  command,
}: {
  platform: AgentPlatform;
  command: string;
}): ReactElement {
  const { t } = useTranslation();
  const { copied, error, copy, pending } = useCopyFeedback();

  return (
    <>
      <p>
        {platform === "windows"
          ? t(($) => $.devices.upgradeWindows)
          : t(($) => $.devices.upgradeUnix)}
      </p>
      <Button
        variant="outline"
        disabled={pending}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => void copy(command)}
      >
        {copied === command ? <Check /> : <Copy />}
        {copied === command ? t(($) => $.common.copied) : t(($) => $.devices.copyUpgrade)}
      </Button>
      <pre tabIndex={0} className={commandStyle}>
        {command}
      </pre>
      {error?.id === command && (
        <div role="alert" className="break-words text-destructive">
          <p>{t(($) => $.devices.upgradeCopyFailed)}</p>
          <ErrorNotice error={error.error} />
        </div>
      )}
      <details>
        <summary className="cursor-pointer">{t(($) => $.devices.upgradeBusy)}</summary>
        <p>{t(($) => $.devices.findAgent)}</p>
      </details>
    </>
  );
}

function PortableDownloads({
  platform,
  version,
}: {
  platform: AgentPlatform;
  version: string;
}): ReactElement {
  const { t } = useTranslation();

  return (
    <>
      <p>{t(($) => $.devices.unpackUpgrade)}</p>
      {agentTargets
        .filter((target) => target.startsWith(platform + "-"))
        .map((target) => {
          const { archive } = packageNames("agent", version, target);
          const url = `/downloads/agent/${version}/${archive}`;

          return (
            <div key={target} className="flex flex-wrap gap-x-3 break-all text-primary underline">
              <a href={url} download>
                {archive}
              </a>
              <a href={url + ".sha256"} download aria-label={archive + ".sha256"}>
                SHA-256
              </a>
            </div>
          );
        })}
      {platform === "macos" && <p>{t(($) => $.devices.macQuarantine)}</p>}
    </>
  );
}

function UpgradeSteps({
  platform,
  upgrade,
}: {
  platform: AgentPlatform;
  upgrade: Upgrade;
}): ReactElement {
  const { t } = useTranslation();
  const [method, setMethod] = useState("");

  const service = services[platform];
  const selectedService = method === "service";
  const portable = method === "portable";
  const container = method === "container";

  return (
    <>
      <label className="block space-y-1">
        <span>{t(($) => $.devices.upgradeMode)}</span>
        <select
          className="min-h-9 w-full rounded border border-border bg-background px-2 max-desk:min-h-11"
          value={method}
          onChange={(event) => setMethod(event.target.value)}
        >
          <option value="" disabled>
            {t(($) => $.devices.chooseMode)}
          </option>
          <option value="foreground">{t(($) => $.devices.installedForeground)}</option>
          <option value="service">{t(($) => $.devices.installedService)}</option>
          <option value="portable">{t(($) => $.devices.unpacked)}</option>
          {platform === "linux" && <option value="container">Docker Compose</option>}
        </select>
      </label>
      {method && (
        <ol className="list-decimal space-y-3 pl-5">
          <li className="space-y-2">
            {selectedService && (
              <>
                <p>{t(($) => $.devices.stopService, { manager: service.manager })}</p>
                <code className={commandStyle}>{service.stop}</code>
              </>
            )}
            {container && <p>{t(($) => $.devices.stopContainer)}</p>}
            {!container && !selectedService && <p>{t(($) => $.devices.stopForeground)}</p>}
            <p>{t(($) => $.devices.waitForCommands)}</p>
          </li>
          <li className="space-y-2">
            {container && <p>{t(($) => $.devices.buildContainer, { version: upgrade.version })}</p>}
            {portable && <PortableDownloads platform={platform} version={upgrade.version} />}
            {!portable && !container && (
              <UpgradeCommand platform={platform} command={upgrade.commands[platform]} />
            )}
          </li>
          <li className="space-y-2">
            {container && <p>{t(($) => $.devices.startContainer)}</p>}
            {selectedService && (
              <>
                <p>{t(($) => $.devices.startService)}</p>
                <code className={commandStyle}>{service.start}</code>
              </>
            )}
            {method === "foreground" && <p>{t(($) => $.devices.startForeground)}</p>}
            {portable && (
              <p>{t(($) => $.devices.startUnpacked, { entry: portableEntry[platform] })}</p>
            )}
            <p>{t(($) => $.devices.verifyUpgrade)}</p>
          </li>
        </ol>
      )}
    </>
  );
}

export function UpgradeDialog({
  deviceName,
  initialPlatform,
  trigger,
  onClose,
}: {
  deviceName: string;
  initialPlatform?: AgentPlatform;
  trigger: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const connection = useBrowserConnection();
  const [upgrade, setUpgrade] = useState<Upgrade>();
  const [platform, setPlatform] = useState<AgentPlatform | undefined>(initialPlatform);

  const { error, refresh } = useRead({
    enabled: true,
    read: ({ signal }) => api<Upgrade>("/api/agent/upgrade-command", { signal }),
    receive(value) {
      setUpgrade(value);
    },
  });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <DialogContent finalFocus={trigger}>
        <DialogHeader>
          <DialogTitle>{t(($) => $.devices.upgradeAgent)}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 overflow-auto break-words p-5 text-sm">
          <p className="break-words font-medium">
            {t(($) => $.devices.upgradeDevice, { device: deviceName })}
          </p>
          {upgrade ? (
            <>
              <p>{t(($) => $.devices.upgradeTarget, { version: upgrade.version })}</p>
              <p className="rounded bg-warning-soft p-3">{t(($) => $.devices.upgradeHint)}</p>
              <AgentPlatformChoice value={platform} onChange={setPlatform} />
              {platform ? (
                <UpgradeSteps key={platform} platform={platform} upgrade={upgrade} />
              ) : (
                <p>{t(($) => $.devices.selectPlatform)}</p>
              )}
            </>
          ) : (
            !error && (
              <p role="status">
                {connection.status === "disconnected"
                  ? t(($) => $.common.connectionUnknown)
                  : t(($) => $.common.loading)}
              </p>
            )
          )}
          {!!error && (
            <div role="alert" className="break-words text-destructive">
              <ErrorNotice error={error} />
            </div>
          )}
          {!upgrade && !!error && (
            <Button variant="outline" onClick={() => void refresh()}>
              <RefreshCw />
              {t(($) => $.common.retry)}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
