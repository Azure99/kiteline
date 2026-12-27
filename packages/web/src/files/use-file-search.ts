import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { SearchResult } from "@kiteline/shared/protocol";
import { rpc } from "../lib/api";
import { browserConnection } from "../lib/browser-connection";
import { newId } from "../lib/id";
import { currentRoute, isWorkspaceRoute, navigationIntent } from "../lib/navigation";
import type { CodeNavigationRequest, NavigationSearchEntry } from "./code-navigation";
import type { DraftStore } from "./drafts";
import {
  cancelFileSearch,
  changeFileSearch,
  endFileNavigation,
  submitFileSearch,
  restoreFileSearch,
  resumeUnavailableFileSearch,
  type FileSearchInput,
  type FileSearchMemory,
  type FileSearchState,
  type FileSearchView,
  type NavigationSession,
  type OpenSearchEntry,
  type FileNavigationState,
} from "./file-search-state";
import { beginFileNavigation, returnToFileOrigin } from "./navigation";
import { NavigationTracker } from "./navigation-tracker";
import { useRead } from "../lib/use-read";
import { deviceFilesResource } from "./read-resource";
import type { ReadOptions } from "../lib/read-controller";
import { manualSearchOptions } from "./manual-search";

const emptyNavigationEntries: NavigationSearchEntry[] = [];
const emptyNavigationSnapshot = () => emptyNavigationEntries;
const subscribeEmptyNavigation = () => () => {};

type SearchStatus = { kind: "cancelled" } | { kind: "error"; error: unknown };

interface SearchActivity {
  busy: boolean;
  status?: SearchStatus;
}

export function useFileSearch({
  memory,
  deviceId,
  workspaceId,
  store,
  onOpen,
  active,
  disabled,
}: {
  memory: FileSearchMemory;
  deviceId: string;
  workspaceId: string;
  store: DraftStore;
  onOpen: OpenSearchEntry;
  active: boolean;
  disabled: boolean;
}): {
  manual: FileSearchState;
  nameSearch: FileNavigationState | undefined;
  session: NavigationSession | undefined;
  view: FileSearchView;
  activity: SearchActivity;
  entries: NavigationSearchEntry[];
  showSearch(): void;
  showCandidates(): void;
  openDocumentAt(index: number): void;
  returnToOrigin(): boolean;
  changeSearch(changes: Partial<FileSearchInput>): void;
  cancel(owner: FileSearchView): void;
  submitSearch(): void;
  retryNavigation(): void;
  navigateName(request: CodeNavigationRequest): void;
} {
  const [manual, setManual] = useState<FileSearchState>(() => {
    const state = memory.fileSearch ?? {
      input: { mode: "content", query: "", includeIgnored: false, wholeWord: false },
    };

    return restoreFileSearch(state, {
      generation: browserConnection.snapshot().connectionGeneration,
      deviceAvailable: !disabled,
    });
  });

  const [nameSearch, setNameSearch] = useState(memory.fileNavigation);
  const [view, setView] = useState<FileSearchView>(memory.fileSearchView ?? "manual");
  const session = nameSearch?.session;

  const [cancelled, setCancelled] = useState(new Set<FileSearchView>());

  const entries = useSyncExternalStore(
    session?.tracker.subscribe ?? subscribeEmptyNavigation,
    session?.tracker.snapshot ?? emptyNavigationSnapshot,
  );

  const manualState = useRef(manual);

  manualState.current = manual;
  const manuallyCancelled = cancelled.has("manual");
  const currentSubmission = manual.submission;
  const previouslyDisabled = useRef(disabled);

  useLayoutEffect(() => {
    const deviceReturned = previouslyDisabled.current && !disabled;

    previouslyDisabled.current = disabled;
    if (!deviceReturned || currentSubmission?.status !== "unavailable") {
      return;
    }

    const next = resumeUnavailableFileSearch(manualState.current);

    manualState.current = next;
    memory.fileSearch = next;
    setManual(next);
  }, [disabled, currentSubmission, memory]);

  const latestDisabled = useRef(disabled);

  latestDisabled.current = disabled;

  const manualRead = useRead(
    manualSearchOptions({
      deviceId,
      workspaceId,
      state: manual,
      enabled: active && !disabled && view === "manual" && !manuallyCancelled,
      current: () => manualState.current,
      connectionGeneration: () => browserConnection.snapshot().connectionGeneration,
      unavailable: () => latestDisabled.current,
      reading: (): boolean => manualRead.handle.snapshot().busy,
      receive(next) {
        manualState.current = next;
        memory.fileSearch = next;
        setManual(next);
      },
    }),
  );

  function navigationOptions({
    session: nextSession,
    cancelled: isCancelled,
  }: {
    session: NavigationSession | undefined;
    cancelled: boolean;
  }): ReadOptions<SearchResult | undefined> {
    return {
      enabled: !disabled && !!nextSession && !isCancelled && view === "navigation",
      dependencies: [deviceId, workspaceId, nextSession?.id],
      resource: deviceFilesResource(deviceId),
      read: async (io) => {
        if (!nextSession) {
          throw new Error("A navigation session is required");
        }

        const result = await rpc(
          deviceId,
          "files.search",
          {
            workspaceId,
            mode: "content",
            query: nextSession.context.query,
            wholeWord: true,
            includeIgnored: false,
          },
          io.signal,
        );

        await nextSession.tracker.readResultMappings(result, io, (ready) => {
          const received = ready && { ...ready, query: nextSession.context.query, wholeWord: true };

          setNameSearch((previous) =>
            previous?.session === nextSession ? { ...previous, result: received } : previous,
          );
        });

        return result;
      },
    };
  }

  const navigationRead = useRead(
    navigationOptions({ session, cancelled: cancelled.has("navigation") }),
  );

  const selectedRead = view === "manual" ? manualRead : navigationRead;
  let status: SearchStatus | undefined;

  if (cancelled.has(view)) {
    status = { kind: "cancelled" };
  } else if (selectedRead.error) {
    status = { kind: "error", error: selectedRead.error };
  }

  const activity: SearchActivity = { busy: selectedRead.busy, status };

  useLayoutEffect(() => {
    memory.fileSearch = manual;
    memory.fileNavigation = nameSearch;
    memory.fileSearchView = view;
  }, [memory, manual, nameSearch, view]);

  function endNavigation(): void {
    navigationRead.handle.stop();
    endFileNavigation(memory);
    setNameSearch(undefined);
    setView("manual");

    setCancelled((previous) => {
      const next = new Set(previous);

      next.delete("navigation");

      return next;
    });
  }

  const followHistory = useEffectEvent((event: PopStateEvent) => {
    if (!session) {
      return;
    }

    const intent = navigationIntent(event);

    if (intent === "view" || intent === "lookup") {
      return;
    }

    const current = history.state?.fileNavigation;

    if (
      intent === "open" ||
      !isWorkspaceRoute(currentRoute(), { deviceId, workspaceId }) ||
      current?.sessionId !== session.id
    ) {
      endNavigation();

      return;
    }

    if (current.kind === "document") {
      setView("navigation");
    }
  });

  useEffect(() => {
    const listener = (event: PopStateEvent) => followHistory(event);

    window.addEventListener("popstate", listener);

    return () => window.removeEventListener("popstate", listener);
  }, []);

  function showSearch() {
    setView("manual");
  }

  function showCandidates(): void {
    setView("navigation");
  }

  function openDocumentAt(index: number) {
    const entry = entries[index];

    if (!session || !entry) {
      return;
    }

    onOpen({
      kind: "lookup",
      entry,
      lookup: { sessionId: session.id, entryKey: entry.key },
    });
  }

  function returnToOrigin(): boolean {
    return !!session && returnToFileOrigin(session.id);
  }

  function changeSearch(changes: Partial<FileSearchInput>): void {
    manualRead.handle.stop();

    setManual((previous) => {
      const next = changeFileSearch(previous, changes);

      manualState.current = next;
      memory.fileSearch = next;

      return next;
    });

    clearCancelled("manual");
  }

  function cancel(owner: FileSearchView): void {
    const reader = owner === "manual" ? manualRead : navigationRead;

    reader.handle.stop();
    if (owner === "manual") {
      const next = cancelFileSearch(manualState.current);

      manualState.current = next;
      memory.fileSearch = next;
      setManual(next);
    }

    setCancelled((previous) => new Set([...previous, owner]));
  }

  function clearCancelled(owner: FileSearchView): void {
    setCancelled((previous) => {
      const next = new Set(previous);

      next.delete(owner);

      return next;
    });
  }

  function submitSearch(): void {
    manualRead.handle.stop();
    const next = submitFileSearch(manualState.current);

    manualState.current = next;
    memory.fileSearch = next;
    setManual(next);
    clearCancelled("manual");
  }

  function retryNavigation(): void {
    if (!session) {
      return;
    }

    clearCancelled("navigation");
    void navigationRead.refresh();
  }

  function navigateName(request: CodeNavigationRequest): void {
    navigationRead.handle.stop();
    endFileNavigation(memory);

    const nextSession: NavigationSession = {
      ...request,
      id: newId(),
      tracker: new NavigationTracker(store, { deviceId, workspaceId }, request),
    };

    beginFileNavigation({ deviceId, workspaceId }, nextSession);
    memory.fileNavigation = { session: nextSession };
    setNameSearch(memory.fileNavigation);
    setView("navigation");
    clearCancelled("navigation");
    navigationRead.handle.update(navigationOptions({ session: nextSession, cancelled: false }));
  }

  return {
    manual,
    nameSearch,
    session,
    view,
    activity,
    entries,
    showSearch,
    showCandidates,
    openDocumentAt,
    returnToOrigin,
    changeSearch,
    cancel,
    submitSearch,
    retryNavigation,
    navigateName,
  };
}
