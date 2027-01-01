import type { Branch, Commit, GitEntry } from "@kiteline/shared/protocol";

// Match the complete RPC record, including write tokens. A path or branch name can outlive its target.
export function reuseGitRows<Row extends GitEntry | Commit | Branch>({
  previous,
  received,
}: {
  previous: Row[] | undefined;
  received: Row[];
}): Row[] {
  if (!previous) {
    return received;
  }

  const byValue = new Map<string, Row>();

  for (const row of previous) {
    byValue.set(JSON.stringify(row), row);
  }

  const rows: Row[] = received.map((row: Row): Row => byValue.get(JSON.stringify(row)) ?? row);

  if (rows.length !== previous.length) {
    return rows;
  }

  return rows.every((row: Row, index: number): boolean => row === previous[index])
    ? previous
    : rows;
}
