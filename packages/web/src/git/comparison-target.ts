import type { GitComparison } from "@kiteline/shared/protocol";
import type { DiffTarget } from "../workspace/pages";

export function comparisonTarget(
  comparison: GitComparison,
  { mode, tipRef }: { mode: "direct" | "merge-base"; tipRef?: string },
): DiffTarget | undefined {
  const baseOid = mode === "direct" ? comparison.baseOid : comparison.mergeBaseOid;

  if (!comparison.baseOid || !baseOid) {
    return undefined;
  }

  return {
    side: "compare",
    baseOid,
    originalBaseOid: comparison.baseOid,
    mergeBaseOid: comparison.mergeBaseOid,
    baseRef: comparison.baseRef,
    tipOid: comparison.tipOid,
    tipRef,
    mode,
  };
}
