import { useImperativeHandle, useState, type Ref, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import type { GitComparison, GitEndpoint } from "@kiteline/shared/protocol";
import { Button } from "../components/ui/button";
import { ErrorNotice } from "../components/error-notice";
import type { ActiveDiff, DiffOpenOptions, DiffTarget } from "../workspace/pages";
import { comparisonOptions, type ComparisonSelection } from "./use-comparison";
import { diffSourceLabel } from "./diff-source-label";
import { comparisonTarget } from "./comparison-target";
import { useRepoRead, type RepoReadPrerequisite } from "./use-repos";
import { ReviewFiles } from "./view-header";

export interface CompareViewHandle {
  refresh(): void;
}

function EndpointPicker({
  label,
  emptyLabel,
  endpoint,
  choices,
  onSelect,
}: {
  label: string;
  emptyLabel: string;
  endpoint?: GitEndpoint;
  choices?: GitComparison;
  onSelect(endpoint?: GitEndpoint): void;
}): ReactElement {
  const { t } = useTranslation();
  const ref = endpoint && "ref" in endpoint ? endpoint.ref : undefined;
  const commit = endpoint && "oid" in endpoint;
  const missing = ref && !choices?.bases.some((base) => base.ref === ref);

  return (
    <div>
      <label className="list-row flex items-center gap-2 px-2 text-xs">
        <span className="shrink-0 text-muted-foreground">{label}</span>
        <select
          className="h-full min-w-0 flex-1 truncate bg-background"
          value={commit ? "commit" : (ref ?? "")}
          onChange={(event) => {
            const value = event.target.value;

            if (value === "commit") {
              onSelect({ oid: "" });
            } else {
              onSelect(value ? { ref: value } : undefined);
            }
          }}
        >
          <option value="">{emptyLabel}</option>
          <option value="commit">{t(($) => $.git.chooseCommit)}</option>
          {missing && <option value={ref}>{ref}</option>}
          {choices?.bases.map((base) => (
            <option key={base.ref} value={base.ref}>
              {base.name}
            </option>
          ))}
        </select>
      </label>
      {commit && (
        <div className="list-row flex items-center px-2">
          <input
            className="h-full w-full rounded border border-border bg-background px-1 font-mono text-xs"
            aria-label={t(($) => $.git.endpointCommit, { label })}
            placeholder={t(($) => $.git.enterFullOid)}
            value={endpoint.oid}
            onChange={(event) => onSelect({ oid: event.target.value.trim().toLowerCase() })}
          />
        </div>
      )}
    </div>
  );
}

export function CompareView({
  ref,
  deviceId,
  workspaceId,
  repoId,
  active,
  discovery,
  resource,
  selection,
  onSelect,
  activeDiff,
  onTarget,
}: {
  ref?: Ref<CompareViewHandle>;
  deviceId: string;
  workspaceId: string;
  repoId: string;
  active: boolean;
  discovery: RepoReadPrerequisite;
  resource: object;
  selection: ComparisonSelection;
  onSelect(selection: ComparisonSelection): void;
  activeDiff?: ActiveDiff;
  onTarget(target: DiffTarget, options?: DiffOpenOptions): void;
}): ReactElement {
  const { t } = useTranslation();
  const [choices, setChoices] = useState<GitComparison>();
  const { base, tip } = selection;

  const ready = [base, tip].every(
    (item) => !item || "ref" in item || /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(item.oid),
  );

  const branch = !base || "ref" in base;
  const mode = branch ? "merge-base" : "direct";
  const tipRef = tip && "ref" in tip ? tip.ref : undefined;

  const { busy, valid, error, refresh } = useRepoRead(
    repoId,
    discovery,
    comparisonOptions({
      target: { deviceId, workspaceId, repoId },
      selection,
      enabled: active && ready,
      resource,
      onChoices: setChoices,
    }),
  );

  useImperativeHandle(ref, () => ({ refresh: () => void refresh() }), [refresh]);

  const defaultBase = choices?.bases.find((option) => option.ref === choices.defaultBaseRef);
  const result = valid && ready ? choices : undefined;
  const target = result && comparisonTarget(result, { mode, tipRef });
  const noCommonBase = branch && result?.baseRef && !result.mergeBaseOid;
  const direct = result && comparisonTarget(result, { mode: "direct", tipRef });

  return (
    <section className="scroll-area min-h-0 flex-1 overflow-auto" aria-busy={busy}>
      {busy && !choices && (
        <p role="status" className="px-2 text-xs">
          {t(($) => $.common.reading)}
        </p>
      )}
      <EndpointPicker
        label={t(($) => $.git.compareFrom)}
        emptyLabel={
          defaultBase
            ? `${defaultBase.name} · ${t(($) => $.git.defaultBase)}`
            : t(($) => $.git.chooseBase)
        }
        endpoint={base}
        choices={choices}
        onSelect={(value) => onSelect({ base: value, tip })}
      />
      <EndpointPicker
        label={t(($) => $.git.compareTo)}
        emptyLabel={t(($) => $.git.compareWorktree)}
        endpoint={tip}
        choices={choices}
        onSelect={(value) => onSelect({ base, tip: value })}
      />
      {choices?.basesTruncated && (
        <p role="status" className="px-2 text-xs text-muted-foreground">
          {t(($) => (choices.bases.length ? $.git.basesTruncated : $.git.noListedBases))}
        </p>
      )}
      {!!error && <ErrorNotice error={error} />}
      {noCommonBase && result?.baseRef && (
        <p role="status" className="px-2 text-xs">
          {t(($) => $.git.noMergeBase, { base: result.baseRef })}
        </p>
      )}
      <Button
        className="my-1 ml-2 min-h-11 py-0 text-xs can-hover:min-h-6"
        disabled={!active || !ready || !valid || busy || !direct}
        onClick={() => {
          const chosen = target ?? direct;

          if (chosen) {
            onTarget(chosen);
          }
        }}
      >
        {noCommonBase ? t(($) => $.git.directComparison) : t(($) => $.git.compare)}
      </Button>
      {activeDiff?.target.side === "compare" && (
        <>
          <h3 className="list-row flex items-center truncate bg-muted px-2 text-xs">
            {diffSourceLabel(t, activeDiff.target)}
          </h3>
          <ReviewFiles diff={activeDiff} visible={active} onTarget={onTarget} />
        </>
      )}
    </section>
  );
}
