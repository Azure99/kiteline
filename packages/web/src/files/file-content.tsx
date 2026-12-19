import { useRead } from "../lib/use-read";
import { useDeviceDisplayStates } from "../devices/use-device-connection-status";
import { useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Download, RefreshCw } from "lucide-react";
import { ErrorNotice } from "../components/error-notice";
import { IconButton } from "../components/icon-button";
import { currentRoute, isWorkspaceRoute } from "../lib/navigation";
import { downloadFile, readContent, type DiskImage, type FileTarget } from "./content";
import type { Draft, DraftStore } from "./drafts";
import { ImagePreview } from "./image-preview";
import { deviceFilesResource } from "./read-resource";

export function FileContent({
  target,
  store,
  active,
  onResolvePath,
}: {
  target: FileTarget & { deviceName: string; workspaceName: string };
  store: DraftStore;
  active: boolean;
  onResolvePath(requested: string, actual: string, draft?: Draft): void;
}): ReactElement {
  const displayState = useDeviceDisplayStates();
  const { t } = useTranslation();
  const [image, setImage] = useState<DiskImage>();
  const { deviceId, workspaceId, path, deviceName, workspaceName } = target;
  const deviceState = displayState(deviceId);

  const { busy, error, refresh } = useRead({
    enabled: active,
    resource: deviceFilesResource(deviceId),
    dependencies: [deviceId, workspaceId, path, deviceName, workspaceName, store],
    read: async ({ signal }) => {
      if (store.find(target)) {
        return;
      }

      return readContent(target, signal);
    },
    receive: (content) => {
      if (!content || !isWorkspaceRoute(currentRoute(), target)) {
        return;
      }

      if (content.kind === "text") {
        const actual = { ...target, path: content.value.target.path };
        const draft = store.open(actual, content.value);

        onResolvePath(path, actual.path, draft);
      } else {
        setImage(content.value);
        onResolvePath(path, content.value.meta.targetPath!);
      }
    },
  });

  const reload = () => void refresh();

  function renderFileBody(): ReactElement {
    if (image) {
      return (
        <ImagePreview
          image={image}
          target={target}
          disabled={!active}
          reloading={busy}
          onReload={reload}
        />
      );
    }

    if (deviceState.status !== "online") {
      return (
        <p role="status" className="p-4 text-sm text-muted-foreground">
          {t(($) => $.common[deviceState.text])}
        </p>
      );
    }

    return (
      <>
        <div className="flex min-h-10 shrink-0 items-center gap-1 border-b border-border px-3">
          <span className="min-w-0 flex-1 truncate text-xs" title={path}>
            {path}
          </span>
          <IconButton label={t(($) => $.common.retry)} disabled={!active || busy} onClick={reload}>
            <RefreshCw />
          </IconButton>
          <IconButton
            label={t(($) => $.files.downloadFile)}
            disabled={!active}
            onClick={() => downloadFile(target)}
          >
            <Download />
          </IconButton>
        </div>
        <p role="status" className="p-4 text-sm text-muted-foreground">
          {busy ? t(($) => $.common.reading) : t(($) => $.files.noText)}
        </p>
      </>
    );
  }

  return (
    <>
      {!!error && (
        <div role="alert" className="break-words px-3 py-2 text-sm text-destructive">
          <ErrorNotice error={error} />
        </div>
      )}
      {renderFileBody()}
    </>
  );
}
