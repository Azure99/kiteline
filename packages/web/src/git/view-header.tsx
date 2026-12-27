import type { ReactElement } from "react";
import type { ActiveDiff, DiffOpenOptions, DiffTarget } from "../workspace/pages";
import { ChevronDown, ChevronRight, Plus, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { IconButton } from "../components/icon-button";
import { fileLocation, locationKey } from "./review";
import { FileIcon } from "../components/file-icon";
import { gitStatusColor } from "./status-label";

export type GitView = "changes" | "history" | "branches" | "compare";

export function revealCurrentFile(row: HTMLElement | null): void {
  row?.scrollIntoView({ block: "nearest" });
}

export function GitFilePath({
  path,
  oldPath,
  title,
}: {
  path: string;
  oldPath?: string;
  title?: string;
}): ReactElement {
  const split = path.lastIndexOf("/");
  const directory = path.slice(0, split);
  const name = path.slice(split + 1);
  const oldName = oldPath?.slice(oldPath.lastIndexOf("/") + 1);
  const description = oldPath ? `${path} ← ${oldPath}` : path;

  return (
    <span className="flex min-w-0 flex-1 items-center gap-1.5" title={title ?? description}>
      <FileIcon path={path} />
      <span className="min-w-0 flex-1 can-hover:flex can-hover:items-baseline can-hover:gap-1.5">
        <span className="block max-w-full shrink-0 truncate whitespace-pre text-[13px] leading-4 in-aria-current:font-semibold">
          {name}
          {oldName && <span className="text-muted-foreground"> ← {oldName}</span>}
        </span>
        {split >= 0 && (
          <span className="block truncate text-[11px] leading-[14px] text-muted-foreground can-hover:text-xs">
            {directory}
          </span>
        )}
      </span>
    </span>
  );
}

export function ReviewFiles({
  diff,
  visible,
  onTarget,
}: {
  diff: ActiveDiff;
  visible: boolean;
  onTarget(target: DiffTarget, options?: DiffOpenOptions): void;
}): ReactElement {
  const { t } = useTranslation();
  const currentKey: string | undefined = diff.file && locationKey(diff.file);

  return (
    <div role="group" aria-label={t(($) => $.git.commitFiles)}>
      {diff.files?.map((item) => {
        const file = fileLocation(item);

        if (!file) {
          const { pathError } = item;

          return (
            pathError !== undefined && (
              <div
                key={`invalid:${item.status}:${pathError}`}
                className="p-2 text-xs text-muted-foreground"
              >
                <span className={gitStatusColor(item.status)}>{item.status}</span>{" "}
                {t(($) => $.git.invalidPath, { path: pathError })}
              </div>
            )
          );
        }

        const key = locationKey(file);
        const current: boolean = currentKey === key;

        return (
          <button
            key={key}
            ref={current && visible ? revealCurrentFile : undefined}
            aria-current={current || undefined}
            className="list-row flex w-full items-center gap-1.5 pr-2 pl-5 text-left text-xs aria-current:bg-primary-soft aria-current:shadow-[inset_2px_0_var(--primary)] hover:bg-muted"
            onClick={(event) => onTarget(diff.target, { file, focusContent: event.detail === 0 })}
          >
            <GitFilePath path={file.path} oldPath={item.oldPath} />
            {item.additions !== undefined && item.deletions !== undefined && (
              <span className="shrink-0 whitespace-nowrap font-mono text-[11px]">
                <span className="text-success">+{item.additions}</span>{" "}
                <span className="text-destructive">−{item.deletions}</span>
              </span>
            )}
            {item.binary && <span className="text-muted-foreground">{t(($) => $.git.binary)}</span>}
            <span className={`font-mono ${gitStatusColor(item.status)}`}>{item.status}</span>
          </button>
        );
      })}
      {diff.files?.length === 0 && (
        <p className="px-3 py-1 text-xs text-muted-foreground">{t(($) => $.git.noFileChanges)}</p>
      )}
    </div>
  );
}

export function GitViewHeader({
  view,
  views = ["changes", "history", "branches", "compare"],
  open = true,
  onToggle,
  count,
  disabled,
  onView,
  onRefresh,
  onCreateBranch,
}: {
  view: GitView;
  views?: readonly GitView[];
  open?: boolean;
  onToggle?: () => void;
  count?: number;
  disabled: boolean;
  onView(view: GitView): void;
  onRefresh(): void;
  onCreateBranch?: () => void;
}): ReactElement {
  const { t, i18n } = useTranslation();

  return (
    <div
      className={`list-toolbar list-heading hide-on-keyboard flex items-center gap-1 border-b border-border px-1 text-xs ${onToggle ? "bg-muted" : ""}`}
    >
      {onToggle && (
        <IconButton
          label={t(($) => (open ? $.common.collapseNamed : $.common.expandNamed), {
            name: t(($) => $.git.views),
          })}
          aria-expanded={open}
          onClick={onToggle}
        >
          {open ? <ChevronDown /> : <ChevronRight />}
        </IconButton>
      )}
      <div
        role="group"
        aria-label={t(($) => $.git.views)}
        className="flex h-full min-w-0 flex-1 gap-1 overflow-x-auto"
      >
        {views.map((id) => (
          <button
            key={id}
            aria-current={view === id ? "true" : undefined}
            onClick={() => onView(id)}
            className={`flex h-full min-w-11 shrink-0 items-center justify-center gap-1 border-b-2 px-1 whitespace-nowrap can-hover:min-w-0 ${view === id ? "border-primary text-primary" : "border-transparent"}`}
          >
            {t(($) => $.git[id])}
            {id === "changes" && count !== undefined && (
              <span className="rounded bg-muted px-1">
                {count.toLocaleString(i18n.resolvedLanguage)}
              </span>
            )}
          </button>
        ))}
      </div>
      {onCreateBranch && (
        <IconButton
          label={t(($) => $.git.createBranch)}
          disabled={disabled}
          onClick={onCreateBranch}
        >
          <Plus />
        </IconButton>
      )}
      {open && (
        <IconButton label={t(($) => $.git.refresh)} disabled={disabled} onClick={onRefresh}>
          <RefreshCw />
        </IconButton>
      )}
    </div>
  );
}
