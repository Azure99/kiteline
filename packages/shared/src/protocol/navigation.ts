export type WorkspaceTool = "terminal" | "files" | "git";
export const reviewQueryKeys = [
  "review",
  "commit",
  "parent",
  "blob",
  "base",
  "tip",
  "baseRef",
  "tipRef",
  "ancestor",
  "mode",
] as const;

export interface WorkspaceQuery extends Partial<Record<(typeof reviewQueryKeys)[number], string>> {
  session?: string;
  repo?: string;
  file?: string;
  line?: number;
  draft?: string;
  folder?: string;
  reveal?: string;
  search?: boolean;
}
export function devicePath(deviceId: string) {
  return `/devices/${encodeURIComponent(deviceId)}`;
}

export function workspacePath(
  deviceId: string,
  workspaceId: string,
  tool: WorkspaceTool = "terminal",
  query: WorkspaceQuery = {},
) {
  const params = new URLSearchParams();

  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === false || (key === "folder" && value === ".")) {
      continue;
    }

    params.set(key, value === true ? "1" : String(value));
  }

  const search = params.toString();

  return `${devicePath(deviceId)}/workspaces/${encodeURIComponent(workspaceId)}/${tool}${search ? `?${search}` : ""}`;
}
