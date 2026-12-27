import { afterEach, expect, test, vi } from "vitest";
import {
  navigate,
  notifyNavigation,
  updateWorkspaceQuery,
  workspacePath,
} from "../src/lib/navigation";
import {
  initialTerminalView,
  watchTerminalViews,
  type TerminalViewRequest,
} from "../src/terminal/use-terminal-view";

afterEach(() => vi.unstubAllGlobals());

const target = { deviceId: "d", workspaceId: "w" };

const path = (session = "x", tool: "terminal" | "files" = "terminal") =>
  workspacePath("d", "w", tool, { session, file: "a.txt" });

function browser() {
  const window = Object.assign(new EventTarget(), {
    location: new URL(path(), "https://kiteline.test"),
  });

  const document = Object.assign(new EventTarget(), { hidden: false, wasDiscarded: false });

  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("PopStateEvent", Event);

  vi.stubGlobal("history", {
    pushState: (_state: unknown, _title: string, next: string) => {
      window.location = new URL(next, window.location);
    },
    replaceState: (_state: unknown, _title: string, next: string) => {
      window.location = new URL(next, window.location);
    },
  });

  let request: TerminalViewRequest | undefined;
  const stop = watchTerminalViews((change) => (request = change(request)));

  return {
    window,
    document,
    stop,
    get request() {
      return request;
    },
    set request(value) {
      request = value;
    },
    traverse(next: string) {
      window.location = new URL(next, window.location);
      window.dispatchEvent(new Event("popstate"));
    },
  };
}

test("navigation with every intent and history traversal never creates a terminal view", () => {
  const page = browser();

  updateWorkspaceQuery(target, { file: undefined }, { replace: true, intent: "open" });
  expect(page.request).toBeUndefined();
  navigate(path("y"));
  expect(page.request).toBeUndefined();
  updateWorkspaceQuery(target, { session: "z" });
  expect(page.request).toBeUndefined();
  notifyNavigation("lookup");
  expect(page.request).toBeUndefined();
  page.traverse(path("x", "files"));
  page.traverse(path());
  expect(page.request).toBeUndefined();
  page.stop();
});

test("navigation preserves matching request identity and discards each mismatched target", () => {
  const page = browser();

  const pending: TerminalViewRequest = {
    ...target,
    sessionId: "x",
    tool: "terminal",
    reportIds: ["question"],
  };

  page.request = pending;
  updateWorkspaceQuery(target, { file: undefined });
  expect(page.request).toBe(pending);
  for (const next of [
    path("y"),
    path("x", "files"),
    workspacePath("d", "other", "terminal", { session: "x" }),
    workspacePath("other", "w", "terminal", { session: "x" }),
  ]) {
    page.request = pending;
    navigate(next);
    expect(page.request).toBeUndefined();
  }

  const workspaceRequest: TerminalViewRequest = { ...target, tool: "terminal", reportIds: [] };

  page.request = workspaceRequest;
  navigate(path("y"));
  expect(page.request).toBe(workspaceRequest);
  page.stop();
});

test("hiding drops pending requests, but later hidden requests survive return", () => {
  const page = browser();
  const terminal = { ...target, sessionId: "x" };
  const pending: TerminalViewRequest = { ...terminal, tool: "terminal", reportIds: ["question"] };

  page.request = pending;
  page.document.hidden = true;
  page.document.dispatchEvent(new Event("visibilitychange"));
  expect(page.request).toBeUndefined();
  page.request = pending;
  page.document.hidden = false;
  page.document.dispatchEvent(new Event("visibilitychange"));
  page.window.dispatchEvent(new Event("pageshow"));
  page.window.dispatchEvent(new Event("focus"));
  expect(page.request).toBe(pending);
  page.window.dispatchEvent(new Event("pagehide"));
  expect(page.request).toBeUndefined();
  page.stop();
});

test("initial viewing requires a confirmed new, visible navigation to a terminal", () => {
  const page = browser();

  const load = (type?: string, wasDiscarded = false, hidden = false) => {
    vi.stubGlobal("performance", { getEntriesByType: () => (type ? [{ type }] : []) });
    Object.assign(page.document, { wasDiscarded, hidden });

    return initialTerminalView();
  };

  expect(load("navigate")).toEqual({
    ...target,
    sessionId: "x",
    tool: "terminal",
    focusInput: false,
    reportIds: [],
  });

  page.window.location.hash = "#notification";
  expect(load("navigate")).toMatchObject({ focusInput: true, reportIds: [] });
  page.window.location.hash = "#notification=old%2Fquestion";
  expect(load("navigate")).toMatchObject({ focusInput: true, reportIds: ["old/question"] });

  const unmount = watchTerminalViews(() => {});

  expect(page.window.location.hash).toBe("");
  expect(load("navigate")?.focusInput).toBe(false);
  unmount();
  expect(load()).toBeUndefined();
  expect(load("reload")).toBeUndefined();
  expect(load("back_forward")).toBeUndefined();
  expect(load("navigate", true)).toBeUndefined();
  expect(load("navigate", false, true)).toBeUndefined();
  page.window.location = new URL(path("x", "files"), page.window.location);
  expect(load("navigate")).toBeUndefined();
  page.stop();
});
