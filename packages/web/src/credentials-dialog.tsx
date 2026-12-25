import { newId } from "./lib/id";
import { useRead } from "./lib/use-read";
import { useState, type FormEvent, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Copy, KeyRound } from "lucide-react";
import { limits, type CliCredential, type Device } from "@kiteline/shared/protocol";
import { api, ApiError, post } from "./lib/api";
import { useCopyFeedback } from "./lib/use-copy-feedback";
import { useBrowserConnection } from "./devices/use-device-connection-status";
import { ErrorNotice } from "./components/error-notice";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import { Textarea } from "./components/ui/textarea";
import { CliLogin } from "./cli/cli-command";

export function Credentials({
  devices,
  loginCommand,
  enabled,
}: {
  devices: Device[];
  loginCommand: string;
  enabled: boolean;
}): ReactElement {
  const { t, i18n } = useTranslation();
  const connection = useBrowserConnection();
  const [credentials, setCredentials] = useState<CliCredential[]>();
  const [issued, setIssued] = useState<{ token: string; credential: CliCredential }>();
  const [noExpiry, setNoExpiry] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const { copied, copy, error: copyError, reset } = useCopyFeedback();

  const {
    busy: reading,
    error: readError,
    handle,
    refresh,
  } = useRead({
    enabled,
    resource: "/api/credentials",
    read: ({ signal }) => api<{ credentials: CliCredential[] }>("/api/credentials", { signal }),
    receive(result) {
      setCredentials(result.credentials);
    },
  });

  async function create(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) {
      return;
    }

    const data = new FormData(event.currentTarget);
    const finish = handle.beginWrite();

    setBusy(true);
    setError(undefined);
    try {
      const result = await post<{ token: string; credential: CliCredential }>("/api/credentials", {
        id: newId(),
        name: data.get("name"),
        deviceIds: data.getAll("device"),
        expiresAt: noExpiry
          ? null
          : new Date(Date.now() + Number(data.get("days")) * 86_400_000).toISOString(),
      });

      setIssued(result);
      reset();
      setCredentials((current) => [result.credential, ...(current ?? [])]);
    } catch (error) {
      setError(error);
    } finally {
      setBusy(false);
      void finish();
    }
  }

  async function revoke(id: string): Promise<void> {
    if (busy) {
      return;
    }

    const finish = handle.beginWrite();

    setBusy(true);
    setError(undefined);
    try {
      await api(`/api/credentials/${encodeURIComponent(id)}`, { method: "DELETE" });
      setCredentials((current) => current?.filter((item) => item.id !== id));
      if (issued?.credential.id === id) {
        setIssued(undefined);
      }
    } catch (error) {
      setError(error);
    } finally {
      setBusy(false);
      void finish();
    }
  }

  return (
    <div className="space-y-5">
      {issued ? (
        <div className="space-y-3 rounded border border-border p-3">
          <CliLogin command={loginCommand} />
          <p>{t(($) => $.credentials.copyOnce)}</p>
          <Textarea
            aria-label={t(($) => $.credentials.token)}
            readOnly
            value={issued.token}
            rows={2}
          />
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void copy(issued.token)}>
              <Copy />
              {copied ? t(($) => $.credentials.copied) : t(($) => $.credentials.copy)}
            </Button>
            <Button variant="outline" onClick={() => setIssued(undefined)}>
              {t(($) => $.credentials.newToken)}
            </Button>
          </div>
          {!!copyError && <ErrorNotice error={copyError.error} />}
        </div>
      ) : (
        <form onSubmit={(event) => void create(event)} className="space-y-3">
          <label className="block space-y-1">
            <span>{t(($) => $.credentials.name)}</span>
            <Input name="name" required maxLength={limits.nameLength} />
          </label>
          <fieldset className="space-y-1">
            <legend className="mb-1">{t(($) => $.credentials.devices)}</legend>
            {!devices.length && <p>{t(($) => $.credentials.noDevices)}</p>}
            {devices.map((device) => (
              <label key={device.id} className="flex min-h-9 items-center gap-2 break-all">
                <input type="checkbox" name="device" value={device.id} />
                <span>{device.name}</span>
              </label>
            ))}
          </fieldset>
          <label className="flex items-center gap-2">
            <span>{t(($) => $.credentials.days)}</span>
            <Input
              className="w-24"
              type="number"
              name="days"
              min={1}
              step={1}
              defaultValue={30}
              required
              disabled={noExpiry}
            />
          </label>
          <label className="flex min-h-9 items-center gap-2">
            <input
              type="checkbox"
              checked={noExpiry}
              onChange={(event) => setNoExpiry(event.target.checked)}
            />
            {t(($) => $.credentials.noExpiry)}
          </label>
          <Button type="submit" disabled={busy || !devices.length || (!credentials && reading)}>
            <KeyRound />
            {t(($) => $.credentials.issue)}
          </Button>
        </form>
      )}
      {!!(error ?? readError) && (
        <div role="alert">
          {error instanceof ApiError && error.code === "conflict" ? (
            t(($) => $.credentials.checkIssued)
          ) : (
            <ErrorNotice error={error ?? readError} />
          )}
        </div>
      )}
      <div className="space-y-3 border-t border-border pt-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-medium">{t(($) => $.credentials.existing)}</h3>
          <Button variant="ghost" disabled={busy || reading} onClick={() => void refresh()}>
            {t(($) => $.common.refresh)}
          </Button>
        </div>
        {!credentials && !readError && connection.status === "disconnected" && (
          <p role="status" className="text-muted-foreground">
            {t(($) => $.common.connectionUnknown)}
          </p>
        )}
        {(busy || reading) && connection.status !== "disconnected" && (
          <p role="status" className="text-muted-foreground">
            {t(($) => $.common.processing)}
          </p>
        )}
        {credentials?.length === 0 && (
          <p className="text-muted-foreground">{t(($) => $.credentials.empty)}</p>
        )}
        {credentials?.map((credential) => (
          <div key={credential.id} className="flex items-start justify-between gap-3">
            <div className="min-w-0 space-y-1 break-words">
              <p className="font-medium">{credential.name}</p>
              <p className="text-xs text-muted-foreground">
                {credential.deviceIds
                  .map((id) => devices.find((device) => device.id === id)?.name ?? id)
                  .join(", ")}
              </p>
              <p className="text-xs text-muted-foreground">
                {credential.expiresAt === null
                  ? t(($) => $.credentials.noExpiry)
                  : t(($) => $.credentials.expires, {
                      time: new Date(credential.expiresAt).toLocaleString(i18n.resolvedLanguage),
                    })}
              </p>
            </div>
            <Button variant="outline" disabled={busy} onClick={() => void revoke(credential.id)}>
              {t(($) => $.credentials.revoke)}
            </Button>
          </div>
        ))}
      </div>
    </div>
  );
}
