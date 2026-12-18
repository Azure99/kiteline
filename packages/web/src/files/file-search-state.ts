import type { SearchResult } from "@kiteline/shared/protocol";
import type { CodeNavigationRequest, NavigationSearchEntry } from "./code-navigation";
import type { NavigationTracker } from "./navigation-tracker";

export type NavigationSession = CodeNavigationRequest & { id: string; tracker: NavigationTracker };
export type SearchResponse = SearchResult & { query: string; wholeWord: boolean };
export type FileSearchView = "manual" | "navigation";
export type OpenSearchEntry = (
  request: { entry: NavigationSearchEntry; focusContent?: boolean } & (
    | { kind: "search"; query: string | undefined; wholeWord: boolean }
    | { kind: "lookup"; lookup: { sessionId: string; entryKey: string } }
  ),
) => void;

export interface FileSearchInput {
  readonly mode: "name" | "content";
  readonly query: string;
  readonly includeIgnored: boolean;
  readonly wholeWord: boolean;
}

export interface FileSearchState {
  input: FileSearchInput;
  result?: SearchResponse;
  submission?: SearchSubmission;
}

export interface SearchSubmission {
  input: FileSearchInput;
  connectionGeneration?: number;
  status:
    | "pending"
    | "interrupted"
    | "succeeded"
    | "response-error"
    | "connection-error"
    | "unavailable";
}

export function changeFileSearch(
  state: FileSearchState,
  changes: Partial<FileSearchInput>,
): FileSearchState {
  return { input: { ...state.input, ...changes } };
}

export function submitFileSearch(state: FileSearchState): FileSearchState {
  return {
    ...state,
    result: undefined,
    submission: { input: state.input, status: "pending" },
  };
}

export function cancelFileSearch(state: FileSearchState): FileSearchState {
  return { ...state, submission: undefined };
}

export function restoreFileSearch(
  state: FileSearchState,
  connection: { generation?: number; deviceAvailable: boolean },
): FileSearchState {
  const submission = state.submission;

  if (!submission) {
    return state;
  }

  const connectionChanged =
    connection.generation !== undefined &&
    submission.connectionGeneration !== connection.generation;

  const deviceReturned = connection.deviceAvailable && submission.status === "unavailable";

  if (!connectionChanged && !deviceReturned) {
    return state;
  }

  return { ...state, submission: { ...submission, status: "pending" } };
}

export function recoverFileSearch(state: FileSearchState): FileSearchState {
  if (!state.submission) {
    return state;
  }

  state.submission.status = "pending";

  return { ...state };
}

export function resumeUnavailableFileSearch(state: FileSearchState): FileSearchState {
  if (state.submission?.status !== "unavailable") {
    return state;
  }

  return recoverFileSearch(state);
}

export interface FileNavigationState {
  session: NavigationSession;
  result?: SearchResponse;
  selection?: { entry: NavigationSearchEntry; requestId: string };
}

export interface FileSearchMemory {
  fileSearch?: FileSearchState;
  fileNavigation?: FileNavigationState;
  fileSearchView?: FileSearchView;
}

export function endFileNavigation(memory: FileSearchMemory) {
  memory.fileNavigation?.session.tracker.dispose();
  memory.fileNavigation = undefined;
  memory.fileSearchView = "manual";
}
