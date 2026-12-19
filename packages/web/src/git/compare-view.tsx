import {
  useImperativeHandle,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type Ref,
  type ReactElement,
} from "react";
import { Check, ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { GitComparisonBase } from "@kiteline/shared/protocol";
import { Button } from "../components/ui/button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../components/ui/menu";
import { ErrorDetails, ErrorNotice } from "../components/error-notice";
import { useDeviceDisplayStates } from "../devices/use-device-connection-status";
import { errorMessage } from "../lib/api";
import type { DiffTarget } from "./diff-view";
import {
  GitComparisonState,
  type ComparisonSelection,
  type GitComparisonView,
} from "./use-comparison";
import { useRepoRead, type RepoReadPrerequisite } from "./use-repos";
import { useGitStatusLabel } from "./status-label";
import { GitFilePath } from "./view-header";

export interface CompareViewHandle {
  refresh(): void;
}

function ComparisonBaseLabel({ text }: { text: string }): ReactElement {
  return (
    <span className="min-w-0 flex-1 truncate text-left [direction:rtl]" title={text}>
      <span dir="ltr">{text}</span>
    </span>
  );
}

export function CompareView({
  ref,
  deviceId,
  workspaceId,
  repoId,
  active,
  visible,
  discovery,
  resource,
  selection,
  target,
  onTarget,
}: {
  ref?: Ref<CompareViewHandle>;
  deviceId: string;
  workspaceId: string;
  repoId: string;
  active: boolean;
  visible: boolean;
  discovery: RepoReadPrerequisite;
  resource: object;
  selection: ComparisonSelection;
  target?: DiffTarget;
  onTarget(target: DiffTarget, focusContent?: boolean): void;
}): ReactElement {
  const { t } = useTranslation();
  const displayState = useDeviceDisplayStates();
  const deviceState = displayState(deviceId);
  const statusLabel = useGitStatusLabel();

  const [state] = useState(
    () => new GitComparisonState(deviceId, workspaceId, repoId, resource, selection),
  );

  useSyncExternalStore(state.subscribe, state.snapshot);
  const enabled = active && visible;
  const { busy, error, handle } = useRepoRead(repoId, discovery, state.options({ enabled }));

  useLayoutEffect(() => state.attachReader(handle), [state, handle]);
  useImperativeHandle(ref, () => ({ refresh: () => void state.refresh() }), [state]);

  const { value, bases, basesTruncated, defaultBaseRef, selectedBaseRef }: GitComparisonView =
    state.view();

  const selectedBase: GitComparisonBase | undefined = bases.find(
    (base: GitComparisonBase): boolean => base.ref === selectedBaseRef,
  );

  const unavailable = deviceState.status !== "online";

  const baseLabel: string = selectedBase
    ? t(($) => $.git.compareBase, { base: selectedBase.name })
    : t(($) => $.git.chooseBase);

  let emptyMessage: string = t(($) => $.git.noFileChanges);

  if (value && !value.baseRef) {
    emptyMessage = t(($) => $.git.noDefaultBase);
  } else if (value && !value.mergeBaseOid && selectedBase) {
    emptyMessage = t(($) => $.git.noMergeBase, { base: selectedBase.name });
  }

  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-busy={busy}>
      {(!unavailable || value) && (
        <div className="shrink-0 border-b border-border px-2 py-1">
          <Menu>
            <MenuTrigger
              disabled={!bases.length && !basesTruncated}
              render={<Button variant="ghost" className="max-w-full text-xs" />}
            >
              <ComparisonBaseLabel text={baseLabel} />
              <ChevronDown />
            </MenuTrigger>
            <MenuContent>
              {basesTruncated && (
                <p role="status" className="max-w-sm px-2 py-1.5 text-xs text-muted-foreground">
                  {bases.length ? t(($) => $.git.basesTruncated) : t(($) => $.git.noListedBases)}
                </p>
              )}
              {bases.map(
                (base: GitComparisonBase): ReactElement => (
                  <MenuItem key={base.ref} onClick={(): void => state.chooseBase(base.ref)}>
                    <span className="size-4 shrink-0">
                      {base.ref === selectedBaseRef && <Check />}
                    </span>
                    <ComparisonBaseLabel text={base.name} />
                    {base.ref === defaultBaseRef && (
                      <span className="text-muted-foreground">{t(($) => $.git.defaultBase)}</span>
                    )}
                  </MenuItem>
                ),
              )}
            </MenuContent>
          </Menu>
        </div>
      )}
      {unavailable && visible && (
        <p role="status" className="shrink-0 px-4 py-2 text-xs text-muted-foreground">
          {t(($) => $.common[deviceState.text])}
        </p>
      )}
      {!!error && (
        <div
          role="alert"
          className="max-h-24 shrink-0 overflow-auto px-4 py-2 text-xs break-words text-destructive"
        >
          {value ? (
            <>
              {t(($) => $.git.staleDiff, { error: errorMessage(error, { diagnostic: false }) })}
              <ErrorDetails error={error} />
            </>
          ) : (
            <ErrorNotice error={error} />
          )}
        </div>
      )}
      <div className="scroll-area min-h-0 flex-1 overflow-auto">
        {value?.files.map((file) => {
          if (file.path === undefined) {
            return (
              <div
                key={`invalid:${file.status}:${file.pathError}`}
                className="border-b border-border px-3 py-2 text-xs break-all text-muted-foreground"
              >
                <span className="mr-2 font-mono">{file.status}</span>
                {t(($) => $.git.invalidPath, { path: file.pathError })}
              </div>
            );
          }

          const path = file.path;
          const untracked = file.status === "?";

          const selected =
            target?.side === "compare" &&
            target.baseRef === value.baseRef &&
            target.path === path &&
            !!target.untracked === untracked;

          const pathTitle = file.oldPath
            ? `${path}\n${t(($) => $.git.previousPath, { path: file.oldPath })}`
            : path;

          const openDiff = (focusContent?: boolean): void => {
            if (!value.baseRef || !selectedBase) {
              return;
            }

            onTarget(
              {
                side: "compare",
                baseRef: value.baseRef,
                baseName: selectedBase.name,
                path,
                ...(untracked ? { untracked: true } : {}),
              },
              focusContent,
            );
          };

          return (
            <button
              key={`${untracked ? "untracked" : "tracked"}:${path}`}
              onClick={() => openDiff()}
              onKeyDown={(event) => {
                if (
                  event.key !== "Enter" ||
                  event.ctrlKey ||
                  event.altKey ||
                  event.metaKey ||
                  event.shiftKey
                ) {
                  return;
                }

                event.preventDefault();
                openDiff(true);
              }}
              aria-current={selected ? "true" : undefined}
              className={`flex min-h-8 w-full items-center gap-2 border-b border-border px-3 text-left text-xs max-desk:min-h-11 ${selected ? "bg-primary-soft shadow-[inset_3px_0_var(--primary)]" : "hover:bg-primary-soft"}`}
            >
              <span className="font-mono text-muted-foreground" title={statusLabel(file.status)}>
                {file.status}
              </span>
              <GitFilePath path={path} stacked title={pathTitle} />
            </button>
          );
        })}
        {!unavailable && !value && !error && (
          <p role="status" className="p-4 text-xs text-muted-foreground">
            {t(($) => $.common.reading)}
          </p>
        )}
        {!error && !unavailable && value && !value.files.length && (
          <p role="status" className="p-4 text-xs text-muted-foreground">
            {emptyMessage}
          </p>
        )}
        {value?.nextOffset !== undefined && (
          <Button
            variant="ghost"
            className="w-full"
            disabled={busy || !enabled}
            onClick={() => void state.loadMore()}
          >
            {t(($) => $.common.more)}
          </Button>
        )}
      </div>
    </section>
  );
}
