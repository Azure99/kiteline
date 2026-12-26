import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { expect, test, vi } from "vitest";
import { parseRoute, tasksPath, workspacePath } from "../src/lib/navigation";

const source = readFileSync(
  new URL("../public/notification-worker/sw.js", import.meta.url),
  "utf8",
);

const report = {
  deviceId: "d/1",
  workspaceId: "w 1",
  sessionId: "s/1",
  noticeId: "approval",
  receivedAt: 1,
};

type Report = typeof report;

interface Card {
  tag: string;
  data: Report;
  closed: boolean;
  close(): void;
}

interface Page {
  url: string;
  visibilityState?: "visible" | "hidden";
  postMessage?(message: unknown): void;
  focus?(): void;
}

interface NotificationOptions {
  tag: string;
  data: Report;
  body: string;
  renotify: boolean;
  silent: boolean;
}

function worker(pages: Page[] = []) {
  const listeners = new Map<string, (event: unknown) => void>();
  const cards: Card[] = [];
  let displayGate = Promise.resolve();
  const replies: unknown[] = [];
  const posted: unknown[] = [];
  const openWindow = vi.fn(async () => {});

  const showNotification = vi.fn(async (_title: string, options: NotificationOptions) => {
    await displayGate;
    for (const card of cards) {
      if (card.tag === options.tag) {
        card.close();
      }
    }

    const card: Card = {
      tag: options.tag,
      data: options.data,
      closed: false,
      close() {
        card.closed = true;
      },
    };

    cards.push(card);
  });

  runInNewContext(source, {
    URL,
    self: {
      addEventListener: (type: string, receive: (event: unknown) => void) =>
        listeners.set(type, receive),
      clients: {
        matchAll: async () =>
          pages.map((page) => ({
            visibilityState: "hidden",
            postMessage: (message: unknown) => posted.push(message),
            focus() {},
            ...page,
          })),
        openWindow,
      },
      registration: {
        getNotifications: async () => cards.filter((card) => !card.closed),
        showNotification,
      },
    },
  });

  return {
    openWindow,
    showNotification,
    posted,
    replies,
    reports: () => cards.filter((card) => !card.closed).map((card) => card.data),
    holdDisplay() {
      let release!: () => void;

      displayGate = new Promise((resolve) => (release = resolve));

      return release;
    },
    send(data: unknown) {
      let completed!: Promise<void>;

      listeners.get("message")!({
        data,
        source: { postMessage: (reply: unknown) => replies.push(reply) },
        waitUntil(done: Promise<void>) {
          completed = done;
        },
      });

      return completed;
    },
    click() {
      let completed!: Promise<void>;
      const close = vi.fn();

      listeners.get("notificationclick")!({
        notification: { data: report, close },
        waitUntil(done: Promise<void>) {
          completed = done;
        },
      });

      expect(close).toHaveBeenCalledOnce();

      return completed;
    },
  };
}

function show(receivedAt: number, changes: Partial<Report> = {}) {
  return {
    type: "notice",
    title: "Workspace · Terminal",
    body: "Program notification",
    report: { ...report, receivedAt, ...changes },
  };
}

test("a notification hands the target to an existing workbench before focusing", async () => {
  const actions: string[] = [];
  const postMessage = vi.fn(() => actions.push("message"));

  const service = worker([
    {
      url: "https://kiteline.test/devices/d/workspaces/w/terminal",
      postMessage,
      focus() {
        actions.push("focus");
      },
    },
  ]);

  await service.click();
  expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: "open-terminal", report });
  expect(actions).toEqual(["message", "focus"]);
  expect(service.openWindow).not.toHaveBeenCalled();
});

test("without a workbench page a notification opens its encoded terminal target for explicit takeover", async (): Promise<void> => {
  const service = worker([{ url: "https://kiteline.test/guide" }]);

  await service.click();

  expect(service.openWindow).toHaveBeenCalledExactlyOnceWith(
    "/devices/d%2F1/workspaces/w%201/terminal?session=s%2F1#notification",
  );
});

test.each([
  { path: "/", workbench: true },
  { path: tasksPath({ deviceId: "d/1", taskId: "task 1" }), workbench: true },
  { path: "/devices", workbench: true },
  { path: "/devices/d%2F1", workbench: true },
  ...(["terminal", "files", "git"] as const).map((tool) => ({
    path: workspacePath("d/1", "w 1", tool, { session: "s/1", file: "a b.txt" }),
    workbench: true,
  })),
  { path: "/guide", workbench: false },
  { path: "/proxy/d/3000/", workbench: false },
  { path: "/absproxy/d/3000/devices/x", workbench: false },
  { path: "/api/session", workbench: false },
])("worker clicks follow the page's supported route at $path", async ({ path, workbench }) => {
  const url = new URL(path, "https://kiteline.test");

  expect(parseRoute(url).valid).toBe(workbench);
  const service = worker([{ url: url.href }]);

  await service.click();
  if (workbench) {
    expect(service.posted).toEqual([{ type: "open-terminal", report }]);
    expect(service.openWindow).not.toHaveBeenCalled();
  } else {
    expect(service.posted).toEqual([]);
    expect(service.openWindow).toHaveBeenCalledOnce();
  }
});

test.each([
  { path: "/devices/d", visibilityState: "visible", shows: false },
  { path: "/devices/d", visibilityState: "hidden", shows: true },
  { path: "/proxy/d/3000/", visibilityState: "visible", shows: true },
] as const)("a $visibilityState page at $path controls card visibility", async (page) => {
  const service = worker([
    { url: `https://kiteline.test${page.path}`, visibilityState: page.visibilityState },
  ]);

  await service.send(show(1));
  expect(service.reports()).toEqual(page.shows ? [report] : []);
  if (page.shows) {
    expect(service.showNotification).toHaveBeenCalledExactlyOnceWith(
      "Workspace · Terminal",
      expect.objectContaining({ body: "Program notification", renotify: true, silent: true }),
    );
  }
});

test("only a later receipt time replaces a card for the same terminal", async () => {
  const service = worker();

  await service.send(show(2));
  await service.send(show(2));
  await service.send(show(1));
  expect(service.showNotification).toHaveBeenCalledOnce();
  await service.send(show(3));
  expect(service.reports()).toEqual([{ ...report, receivedAt: 3 }]);
});

test("clear closes only its full terminal target and clear-all closes every card", async () => {
  const service = worker();
  const otherDevice = show(2, { deviceId: "other" });
  const otherWorkspace = show(3, { workspaceId: "other" });
  const otherSession = show(4, { sessionId: "other" });

  await service.send(show(1));
  await service.send(otherDevice);
  await service.send(otherWorkspace);
  await service.send(otherSession);

  expect(service.reports()).toEqual([
    report,
    otherDevice.report,
    otherWorkspace.report,
    otherSession.report,
  ]);

  await service.send({ type: "clear", report });

  expect(service.reports()).toEqual([
    otherDevice.report,
    otherWorkspace.report,
    otherSession.report,
  ]);

  await service.send({ type: "clear-all" });
  expect(service.reports()).toEqual([]);
});

test("a delayed activation or a legacy terminal-only clear leaves a newer card alone", async () => {
  const service = worker();
  const current = show(2, { noticeId: "correction" });
  const { deviceId, workspaceId, sessionId } = report;

  await service.send(show(1));
  await service.send(current);
  await service.send({ type: "clear", report });
  await service.send({ type: "clear", report: { deviceId, workspaceId, sessionId } });
  expect(service.reports()).toEqual([current.report]);
  await service.send({ type: "clear", report: current.report });
  expect(service.reports()).toEqual([]);
});

test("a clear arriving during a show waits and closes that card", async () => {
  const service = worker();
  const release = service.holdDisplay();
  const shown = service.send(show(1));

  await setImmediate();
  const cleared = service.send({ type: "clear", report });

  await setImmediate();
  release();
  await Promise.all([shown, cleared]);
  expect(service.reports()).toEqual([]);
});

test("a failed show reports to its page and later messages continue", async () => {
  const service = worker();

  service.showNotification.mockRejectedValueOnce(new Error("Permission denied"));
  await service.send(show(1));

  expect(service.replies).toEqual([
    { type: "notification-error", error: "Error: Permission denied" },
  ]);

  await service.send(show(2));
  expect(service.reports()).toEqual([{ ...report, receivedAt: 2 }]);
});
