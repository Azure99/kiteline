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
  once: false,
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

interface SyncMessage {
  type: "sync";
  keep: string[];
  show: {
    title: string;
    body: string;
    report: Omit<Report, "once">;
    once: boolean;
  }[];
}

function sync(...reports: Report[]): SyncMessage {
  return {
    type: "sync",
    keep: reports.map((item) => item.noticeId),
    show: reports.map(({ once, ...target }) => ({
      title: "Workspace · Terminal",
      body: "Program notification",
      report: target,
      once,
    })),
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
    "/devices/d%2F1/workspaces/w%201/terminal?session=s%2F1#notification=approval",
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

  await service.send(sync(report));
  expect(service.reports()).toEqual(page.shows ? [report] : []);
  if (page.shows) {
    expect(service.showNotification).toHaveBeenCalledExactlyOnceWith(
      "Workspace · Terminal",
      expect.objectContaining({ body: "Program notification", renotify: true, silent: true }),
    );
  }
});

test("the active question can revert to a previous report without replaying duplicate deliveries", async (): Promise<void> => {
  const service = worker();
  const newer = { ...report, noticeId: "later-question" };

  await service.send(sync(report));
  await service.send(sync(report));
  expect(service.showNotification).toHaveBeenCalledOnce();
  await service.send(sync(newer));
  expect(service.reports()).toEqual([newer]);
  await service.send(sync(report));
  expect(service.reports()).toEqual([report]);
});

test("a sync closes obsolete cards even with a visible workbench and leaves one-time events alone", async (): Promise<void> => {
  const pages: Page[] = [];
  const service = worker(pages);
  const another = { ...report, noticeId: "other", workspaceId: "other" };
  const completion = { ...report, noticeId: "finished", deviceId: "other", once: true };

  await service.send(sync(report, another, completion));
  expect(service.reports()).toEqual([report, another, completion]);
  pages.push({ url: "https://kiteline.test/devices", visibilityState: "visible" });
  await service.send(sync(another));
  expect(service.reports()).toEqual([another, completion]);
  await service.send({ type: "clear-all" });
  expect(service.reports()).toEqual([]);
});

test("a legacy page cannot clear or overwrite a current card with a single-target message", async (): Promise<void> => {
  const service = worker();
  const { deviceId, workspaceId, sessionId } = report;

  await service.send(sync(report));
  await service.send({ type: "clear", report: { deviceId, workspaceId, sessionId } });
  await service.send({ type: "notice", report: { ...report, noticeId: "old" } });
  expect(service.reports()).toEqual([report]);
});

test("a clear arriving during a show waits and closes that card", async () => {
  const service = worker();
  const release = service.holdDisplay();
  const shown = service.send(sync(report));

  await setImmediate();
  const cleared = service.send(sync());

  await setImmediate();
  release();
  await Promise.all([shown, cleared]);
  expect(service.reports()).toEqual([]);
});

test("a failed show reports to its page and later messages continue", async () => {
  const service = worker();

  service.showNotification.mockRejectedValueOnce(new Error("Permission denied"));
  await service.send(sync(report));

  expect(service.replies).toEqual([
    { type: "notification-error", error: "Error: Permission denied" },
  ]);

  await service.send(sync(report));
  expect(service.reports()).toEqual([report]);
});
