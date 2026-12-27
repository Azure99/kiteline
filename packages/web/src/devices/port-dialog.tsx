import { useRead } from "../lib/use-read";
import { ErrorNotice } from "../components/error-notice";
import { useTranslation } from "react-i18next";
import { useRef, useState, type ReactElement } from "react";
import { Copy, ExternalLink, RefreshCw } from "lucide-react";
import { appVersion, type Device, type ListeningPorts } from "@kiteline/shared/protocol";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "../components/ui/dialog";
import { IconButton } from "../components/icon-button";
import { rpc } from "../lib/api";
import { serviceURL } from "../lib/device-service";
import { useCopyFeedback } from "../lib/use-copy-feedback";
import { useDeviceDisplayStates } from "./use-device-connection-status";

export function viteGuide(language: string): string {
  const section = language.startsWith("zh") ? ".md#配置-vite" : ".en.md#configure-vite";

  return `https://github.com/Azure99/kiteline/blob/v${appVersion}/docs/guide/usage${section}`;
}

export function PortDialog({
  device,
  onClose,
}: {
  device: Device;
  onClose: () => void;
}): ReactElement {
  const { t, i18n } = useTranslation();
  const displayState = useDeviceDisplayStates()(device);

  const input = useRef<HTMLInputElement>(null);
  const [port, setPort] = useState("");
  const [retain, setRetain] = useState(false);
  const [ports, setPorts] = useState<ListeningPorts>();
  const { copied, error: copyError, copy, reset } = useCopyFeedback();

  const {
    busy: loading,
    error,
    refresh,
  } = useRead({
    enabled: true,
    dependencies: [
      device.id,
      device.status,
      device.release?.agentVersion,
      device.release?.serverVersion,
    ],
    read: ({ signal }) => rpc(device.id, "ports.list", {}, signal),
    receive(value) {
      setPorts(value);
    },
  });

  const value = /^\d{1,5}$/.test(port) ? Number(port) : 0;
  const service = value >= 1 && value <= 65535 ? serviceURL(device.id, value, retain) : undefined;
  const url = service?.href;
  const copyFailure = copyError?.id === url ? copyError : undefined;

  function open() {
    if (url) {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <DialogContent initialFocus={input}>
        <DialogHeader>
          <DialogTitle>{t(($) => $.shell.openPort)}</DialogTitle>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            open();
          }}
        >
          <div className="space-y-4 overflow-auto p-5">
            <p className="break-all text-sm font-medium">{device.name}</p>
            <label className="block space-y-2 text-sm">
              <span className="block">{t(($) => $.devices.port)}</span>
              <Input
                ref={input}
                aria-label={t(($) => $.devices.port)}
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={5}
                value={port}
                onChange={(event) => {
                  setPort(event.target.value);
                  reset();
                }}
              />
            </label>
            <fieldset className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
              <legend className="sr-only">{t(($) => $.devices.proxyPath)}</legend>
              <label className="flex min-h-8 items-center gap-2 max-desk:min-h-11">
                <input
                  type="radio"
                  name="proxy-mode"
                  checked={!retain}
                  onChange={() => {
                    setRetain(false);
                    reset();
                  }}
                />
                <span>
                  <span className="block">{t(($) => $.devices.stripPrefix)}</span>
                </span>
              </label>
              <label className="flex min-h-8 items-center gap-2 max-desk:min-h-11">
                <input
                  type="radio"
                  name="proxy-mode"
                  checked={retain}
                  onChange={() => {
                    setRetain(true);
                    reset();
                  }}
                />
                <span>
                  <span className="block">{t(($) => $.devices.keepPrefix)}</span>
                  <span className="block text-xs text-muted-foreground">
                    {t(($) => $.devices.keepPrefixHelp)}
                  </span>
                </span>
              </label>
            </fieldset>
            <a
              className="block w-fit text-sm text-primary underline"
              href={viteGuide(i18n.language)}
              target="_blank"
              rel="noreferrer"
            >
              {t(($) => $.devices.configureVite)}
            </a>
            {service && (
              <div className="space-y-1 text-xs">
                <p className="text-muted-foreground">{t(($) => $.devices.openURL)}</p>
                <p className="select-text break-all font-mono">{service.href}</p>
                {retain && (
                  <>
                    <p className="text-muted-foreground">{t(($) => $.devices.projectBase)}</p>
                    <p className="select-text break-all font-mono">{service.pathname}</p>
                  </>
                )}
              </div>
            )}
            <div>
              <div className="mb-1 flex items-center justify-between text-xs text-muted-foreground">
                <span>{t(($) => $.devices.listeningPorts)}</span>
                <IconButton
                  label={t(($) => $.devices.refreshPorts)}
                  onClick={() => void refresh()}
                  disabled={loading}
                >
                  <RefreshCw />
                </IconButton>
              </div>
              {!ports && !error && displayState.status !== "online" && (
                <p role="status" className="text-sm text-muted-foreground">
                  {t(($) => $.common[displayState.text])}
                </p>
              )}
              {loading && displayState.status === "online" && (
                <p role="status" className="text-sm text-muted-foreground">
                  {t(($) => $.common.reading)}
                </p>
              )}
              {!!error && (
                <div role="alert" className="break-words text-sm text-destructive">
                  <ErrorNotice error={error} />
                </div>
              )}
              {ports && (
                <div className="flex flex-wrap gap-2">
                  {ports.ports.map((entry) => (
                    <Button
                      key={entry}
                      variant="outline"
                      aria-pressed={entry === value}
                      className={entry === value ? "bg-primary-soft text-primary" : undefined}
                      onClick={() => {
                        setPort(String(entry));
                        reset();
                      }}
                    >
                      {entry}
                    </Button>
                  ))}
                  {ports.ports.length === 0 && (
                    <p className="text-sm text-muted-foreground">{t(($) => $.devices.noPorts)}</p>
                  )}
                </div>
              )}
              {ports?.truncated && (
                <p className="mt-2 text-xs text-muted-foreground">
                  {t(($) => $.devices.partialPorts)}
                </p>
              )}
            </div>
            {port && !url && (
              <p role="alert" className="text-sm text-destructive">
                {t(($) => $.devices.portRange)}
              </p>
            )}
            {url && (copied === url || copyFailure) && (
              <div role="status" className="text-sm text-muted-foreground">
                {copyFailure ? (
                  <ErrorNotice error={copyFailure.error} />
                ) : (
                  t(($) => $.common.copied)
                )}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={!url}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => {
                if (url) {
                  void copy(url);
                }
              }}
            >
              <Copy />
              {t(($) => $.devices.copyLink)}
            </Button>
            <Button type="submit" disabled={!url}>
              <ExternalLink />
              {t(($) => $.common.open)}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
