import { expect, test } from "vitest";
import { DraftStore } from "../src/files/drafts";
import {
  cancelFileSearch,
  changeFileSearch,
  endFileNavigation,
  submitFileSearch,
  restoreFileSearch,
  recoverFileSearch,
  resumeUnavailableFileSearch,
  type FileSearchState,
  type SearchSubmission,
  type FileSearchInput,
  type SearchResponse,
} from "../src/files/file-search-state";
import { inspectNavigation } from "../src/files/navigation-candidates";
import { NavigationTracker } from "../src/files/navigation-tracker";
import { WorkspaceMemories } from "../src/workspace/memory";
import { diskText } from "./disk-text";

const target = { deviceId: "device", workspaceId: "workspace" };

const input: FileSearchInput = {
  mode: "content",
  query: "name",
  includeIgnored: true,
  wholeWord: true,
};

const result: SearchResponse = {
  query: "name",
  wholeWord: true,
  matches: [{ path: "main.ts", line: 1, text: "name();" }],
  truncated: false,
};

test("entering a search query does not submit it", () => {
  const state = changeFileSearch(
    { input: { mode: "content", query: "", includeIgnored: false, wholeWord: false } },
    { query: "name" },
  );

  expect(state.input.query).toBe("name");
  expect(state.submission?.input).toBeUndefined();
  expect(state.result).toBeUndefined();
});

test("submitting records every query parameter before a result exists", () => {
  const state = submitFileSearch({ input, result });

  expect(state.submission?.input).toEqual(input);
  expect(state.result).toBeUndefined();
  expect(state.input).toEqual(input);
});

test.each<Partial<FileSearchInput>>([
  { query: "other" },
  { mode: "name" },
  { includeIgnored: false },
  { wholeWord: false },
])("editing search parameters revokes the submitted query and old result: %j", (changes) => {
  const state = changeFileSearch({ ...submitFileSearch({ input }), result }, changes);

  expect(state.input).toEqual({ ...input, ...changes });
  expect(state.submission?.input).toBeUndefined();
  expect(state.result).toBeUndefined();
});

test("cancelling revokes the query while retaining its form and displayed matches", () => {
  const state = cancelFileSearch({ ...submitFileSearch({ input }), result });

  expect(state.input).toEqual(input);
  expect(state.result).toEqual(result);
  expect(state.submission?.input).toBeUndefined();
  const retried = submitFileSearch(state);

  expect(retried.submission?.input).toEqual(input);
  expect(retried.result).toBeUndefined();
});

test.each([undefined, result])(
  "Workspace memory retains a submitted query with or without a completed result: %j",
  (completed) => {
    const memories = new WorkspaceMemories();
    const memory = memories.forTarget(target);

    memory.fileSearch = { ...submitFileSearch({ input }), result: completed };
    endFileNavigation(memory);
    const returned = memories.forTarget(target).fileSearch;

    expect(returned?.input).toEqual(input);
    expect(returned?.submission?.input).toEqual(input);
    expect(returned?.result).toEqual(completed);
    memories.clear();
  },
);

test("Workspace memory keeps an edited or cancelled form without restoring a submitted query", () => {
  const memories = new WorkspaceMemories();
  const memory = memories.forTarget(target);

  memory.fileSearch = cancelFileSearch({ ...submitFileSearch({ input }), result });
  endFileNavigation(memory);
  expect(memories.forTarget(target).fileSearch).toEqual({ input, result, submission: undefined });
  memory.fileSearch = changeFileSearch(memory.fileSearch, { query: "unsubmitted" });
  endFileNavigation(memory);

  expect(memories.forTarget(target).fileSearch).toEqual({
    input: { ...input, query: "unsubmitted" },
  });

  memories.clear();
});

test("ending name navigation disposes its tracker while preserving ordinary submitted search", () => {
  const store = new DraftStore();

  store.observeDevices([
    {
      id: target.deviceId,
      name: "Device",
      status: "online",
      lastSeenAt: null,
      editorBytes: 1024,
    },
  ]);

  const draft = store.open(
    { ...target, path: "main.ts", deviceName: "Device", workspaceName: "Workspace" },
    diskText({ path: "main.ts", text: "name();", revision: "initial" }),
  );

  const request = {
    initialGroup: "definitions" as const,
    context: inspectNavigation(draft.state!, "name"),
    origin: { path: draft.path, draftId: draft.id, line: 1, column: 0 },
  };

  const tracker = new NavigationTracker(store, target, request);
  const memories = new WorkspaceMemories();
  const memory = memories.forTarget(target);

  memory.fileSearch = { ...submitFileSearch({ input }), result };
  memory.fileNavigation = { session: { ...request, id: "lookup", tracker } };
  memory.fileSearchView = "navigation";
  expect(tracker.snapshot().length).toBeGreaterThan(0);

  endFileNavigation(memory);

  expect(tracker.snapshot()).toEqual([]);
  expect(memory.fileNavigation).toBeUndefined();
  expect(memory.fileSearchView).toBe("manual");
  expect(memories.forTarget(target).fileSearch?.submission?.input).toEqual(input);
  expect(memories.forTarget(target).fileSearch?.result).toEqual(result);
  memories.clear();
  store.clear();
});

test.each<SearchSubmission["status"]>(["succeeded", "response-error", "connection-error"])(
  "a %s submission does not rerun merely because its workspace is mounted again",
  (status) => {
    const state: FileSearchState = {
      input,
      result,
      submission: { input, status, connectionGeneration: 1 },
    };

    expect(restoreFileSearch(state, { generation: 1, deviceAvailable: true })).toBe(state);
  },
);

test("a successful event reconnection while away schedules exactly the current submission", () => {
  const previous: FileSearchState = {
    input,
    result,
    submission: { input, status: "succeeded", connectionGeneration: 1 },
  };

  const resumed = restoreFileSearch(previous, { generation: 2, deviceAvailable: true });

  expect(resumed.submission?.status).toBe("pending");
  expect(resumed.result).toBe(result);
  expect(previous.submission?.status).toBe("succeeded");

  expect(restoreFileSearch(previous, { generation: undefined, deviceAvailable: true })).toBe(
    previous,
  );
});

test.each<SearchSubmission["status"]>([
  "succeeded",
  "response-error",
  "connection-error",
  "unavailable",
])("device recovery only retries unavailable current submissions: %s", (status) => {
  const state: FileSearchState = { input, result, submission: { input, status } };
  const next = resumeUnavailableFileSearch(state);

  if (status === "unavailable") {
    expect(next.submission?.status).toBe("pending");
  } else {
    expect(next).toBe(state);
  }
});

test("cancelled and edited searches stay cancelled through server and device recovery", () => {
  for (const state of [
    cancelFileSearch(submitFileSearch({ input, result })),
    changeFileSearch({ input }, { query: "other" }),
  ]) {
    expect(recoverFileSearch(state)).toBe(state);
    expect(resumeUnavailableFileSearch(state)).toBe(state);
    expect(restoreFileSearch(state, { generation: 2, deviceAvailable: true })).toBe(state);
  }
});
