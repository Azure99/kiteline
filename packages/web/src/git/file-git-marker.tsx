import { useTranslation } from "react-i18next";
import type { ReactElement } from "react";
import type { FileGitMarker as Marker } from "./file-tree-status";
import { useGitStatusLabel } from "./status-label";

export function FileGitMarker({ marker }: { marker?: Marker }): ReactElement {
  const { t } = useTranslation();
  const statusLabel = useGitStatusLabel();
  let className = "text-warning";

  if (marker === "U") {
    className = "text-destructive";
  } else if (marker === "A") {
    className = "text-success";
  }

  const label =
    marker === "directory" ? t(($) => $.git.containsChanges) : marker && statusLabel(marker);

  return (
    <span
      className={`flex w-4 shrink-0 items-center justify-center font-mono text-xs ${className}`}
    >
      {marker && (
        <span role="img" aria-label={label} title={label}>
          {marker === "directory" ? "•" : marker}
        </span>
      )}
    </span>
  );
}
