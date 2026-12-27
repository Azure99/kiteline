import { setImmediate } from "node:timers/promises";
import type {
  BrowserEvent,
  ProgramReport,
  SessionRoster,
  SessionRow,
  TerminalReport,
} from "@kiteline/shared/protocol";
import { afterEach, assert, beforeEach, expect, test, vi, type Mock } from "vitest";
import type { BrowserConnectionSnapshot } from "../src/lib/browser-connection";

const hooks = vi.hoisted(() => ({ useEffect: vi.fn(), useRef: vi.fn() }));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: hooks.useEffect,
  useEffectEvent: <T>(callback: T) => callback,
  useRef: hooks.useRef,
}));

let notifications: typeof import("../src/terminal/system-notifications");
const target = { deviceId: "device", workspaceId: "workspace", sessionId: "session" };

const row: SessionRow = {
  id: target.sessionId,
  workspaceId: target.workspaceId,
  name: "Terminal",
  state: "running",
  webStatus: "available",
};

const receivedAt = Date.parse("2026-12-27T10:00:00Z");

const question: ProgramReport = {
  state: "blocked",
  title: "Permission",
  body: "Continue?",
  reportId: "question",
  programId: "worker",
  receivedAt,
};

const ordinary: TerminalReport = {
  state: "notice",
  title: "Build",
  body: "Check the logs",
  reportId: "ordinary",
  receivedAt,
};

function completion(state: "done" | "error"): BrowserEvent {
  return {
    type: "terminal.notice",
    ...target,
    noticeId: state,
    reportedAt: receivedAt,
    name: row.name,
    notice: { title: state, body: "Build result", state },
  };
}

type WorkerMessage =
  | { type: "clear-all" }
  | { type: "sync"; keep: string[]; show: { report: { noticeId: string } }[] };

interface Worker {
  scriptURL: string;
  state: string;
  postMessage(message: WorkerMessage): void;
}

interface Registration {
  active?: Worker;
  installing?: EventTarget & Worker;
  update: () => Promise<void>;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;

  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });

  return { promise, resolve, reject };
}

const unmounts: (() => void)[] = [];

beforeEach(async () => {
  vi.clearAllMocks();
  vi.resetModules();

  notifications = await import("../src/terminal/system-notifications");
});

afterEach(() => {
  for (const unmount of unmounts.splice(0)) {
    unmount();
  }

  vi.unstubAllGlobals();
});

async function fixture(initialStatus: "pending" | "connected" = "connected"): Promise<{
  current: Registration;
  update: Mock<() => Promise<void>>;
  register: Mock<(url: string) => Promise<Registration>>;
  getRegistration: Mock<() => Promise<Registration | undefined>>;
  deliveries(): { keep: string[]; show: string[] }[];
  posts: WorkerMessage[];
  roster(session?: SessionRow): void;
  mount(
    onError?: Mock<(cause: unknown) => void>,
    enabled?: boolean,
  ): { unmount: () => void; setEnabled: (next: boolean) => void };
  recovered(): void;
  receive(message: BrowserEvent): void;
  workerError(message: string): void;
}> {
  const { browserConnection } = await import("../src/lib/browser-connection");
  const subscribers = new Set<() => void>();
  let roster: SessionRoster | undefined;
  let status: BrowserConnectionSnapshot["status"] = initialStatus;
  let connectionGeneration = 0;

  function publish(): void {
    for (const listener of subscribers) {
      listener();
    }
  }

  vi.spyOn(browserConnection, "snapshot").mockImplementation(() => ({
    status,
    connectionGeneration,
    rosters: roster && { [target.deviceId]: roster },
  }));

  vi.spyOn(browserConnection, "subscribe").mockImplementation((listener) => {
    subscribers.add(listener);

    return () => subscribers.delete(listener);
  });

  const posts: WorkerMessage[] = [];
  const update = vi.fn(async () => {});

  const current: Registration = { update };

  const register = vi.fn(async (url: string): Promise<Registration> => {
    const worker: Worker = {
      scriptURL: new URL(url, "https://kiteline.test").href,
      state: "activated",
      postMessage: (message) => posts.push(message),
    };

    if (!current.active) {
      current.active = worker;
    } else if (current.active.scriptURL !== worker.scriptURL && !current.installing) {
      current.installing = Object.assign(new EventTarget(), worker, { state: "installing" });
    }

    return current;
  });

  const getRegistration = vi.fn(async (): Promise<Registration | undefined> => current);

  const browser = Object.assign(new EventTarget(), {
    Notification: { requestPermission: async () => "granted" },
  });

  const serviceWorker = Object.assign(new EventTarget(), { register, getRegistration });

  vi.stubGlobal("window", browser);
  vi.stubGlobal("navigator", { serviceWorker });
  vi.stubGlobal("Notification", browser.Notification);

  await notifications.enableSystemNotifications();
  register.mockClear();

  return {
    current,
    update,
    register,
    getRegistration,
    posts,
    deliveries: () =>
      posts
        .filter((message) => message.type === "sync")
        .map((message) => ({
          keep: message.keep,
          show: message.show.map((card) => card.report.noticeId),
        })),
    roster(session?: SessionRow): void {
      const revision = (roster?.revision ?? 0) + 1;

      roster = {
        epoch: "server",
        revision,
        sessions: session ? [{ ...session, revision }] : [],
      };

      publish();
    },
    mount(onError = vi.fn(), enabled = true) {
      const seen = { current: undefined };
      let cleanup: (() => void) | undefined;

      const unmount = () => {
        cleanup?.();
        cleanup = undefined;
      };

      const setEnabled = (next: boolean) => {
        unmount();
        hooks.useRef.mockReturnValueOnce(seen);
        notifications.useSystemNotifications(next, [], onError);
        cleanup = hooks.useEffect.mock.lastCall![0]();
      };

      setEnabled(enabled);
      unmounts.push(unmount);

      return { unmount, setEnabled };
    },
    recovered() {
      if (status === "connected") {
        connectionGeneration++;
      }

      status = "disconnected";
      publish();
      status = "connected";
      publish();
      browser.dispatchEvent(new Event("kiteline:connected"));
    },
    receive(message: BrowserEvent) {
      browser.dispatchEvent(new CustomEvent("kiteline:event", { detail: message }));
    },
    workerError(message: string) {
      serviceWorker.dispatchEvent(
        new MessageEvent("message", { data: { type: "notification-error", error: message } }),
      );
    },
  };
}

test("waiting has priority over a later notice, its removal and live main program results", async (): Promise<void> => {
  const page = await fixture();

  page.mount();
  page.roster({ ...row, status: question });
  page.roster({ ...row, status: question, pendingNotice: ordinary });
  page.receive(completion("done"));
  page.receive(completion("error"));
  page.roster({ ...row, status: question });
  await setImmediate();

  for (const delivery of page.deliveries()) {
    expect(delivery.keep).toEqual([question.reportId]);
  }

  expect(page.deliveries().flatMap((delivery) => delivery.show)).toEqual([question.reportId]);
  page.roster({ ...row, status: question, programVisited: true });
  await setImmediate();
  expect(page.deliveries().at(-1)).toEqual({ keep: [], show: [] });
});

test("a covered notice stays known when the question is answered, but a new page can alert", async (): Promise<void> => {
  const page = await fixture();
  const first = page.mount();
  const pending = { ...row, pendingNotice: ordinary };

  page.roster(pending);
  page.roster({ ...pending, status: question });
  page.roster(pending);
  await setImmediate();

  expect(page.deliveries()).toEqual([
    { keep: ["ordinary"], show: ["ordinary"] },
    { keep: ["question"], show: ["question"] },
    { keep: ["ordinary"], show: [] },
  ]);

  first.unmount();
  page.mount();
  await setImmediate();
  expect(page.deliveries().at(-1)).toEqual({ keep: ["ordinary"], show: ["ordinary"] });
});

test.each([
  { initialStatus: "pending", failure: "the first handshake fails" },
  { initialStatus: "connected", failure: "an established connection drops" },
] as const)(
  "after $failure, recovery rechecks waiting without replaying covered notices",
  async ({ initialStatus }): Promise<void> => {
    const page = await fixture(initialStatus);
    const pending = { ...row, pendingNotice: ordinary };
    const waiting = { ...pending, status: question };

    page.mount();
    page.roster(waiting);
    page.recovered();
    page.roster(waiting);
    page.roster(pending);
    page.recovered();
    await setImmediate();

    expect(page.deliveries()).toEqual([
      { keep: [question.reportId], show: [question.reportId] },
      { keep: [question.reportId], show: [question.reportId] },
      { keep: [ordinary.reportId], show: [] },
      { keep: [ordinary.reportId], show: [] },
    ]);
  },
);

test("a still waiting question can return after the newer one ends", async (): Promise<void> => {
  const page = await fixture();
  const later = { ...question, reportId: "later", programId: "other" };

  page.mount();
  page.roster({ ...row, status: question });
  page.roster({ ...row, status: later });
  page.roster({ ...row, status: question });
  page.roster();
  await setImmediate();

  expect(page.deliveries()).toEqual([
    { keep: ["question"], show: ["question"] },
    { keep: ["later"], show: ["later"] },
    { keep: ["question"], show: ["question"] },
    { keep: [], show: [] },
  ]);
});

test("a visit to the program does not suppress the independent notice or live completion", async (): Promise<void> => {
  const page = await fixture();

  page.mount();
  page.roster({ ...row, programVisited: true, status: question, pendingNotice: ordinary });
  page.receive(completion("done"));
  page.receive(completion("error"));
  page.roster({ ...row, pendingNotice: ordinary });
  await setImmediate();

  expect(page.deliveries().flatMap((delivery) => delivery.show)).toEqual([
    "ordinary",
    "done",
    "error",
  ]);
});

test.each([false, true])(
  "a failed registration continues delivery and reports only to its subscribed instance (remount=%s)",
  async (remount): Promise<void> => {
    const page = await fixture();
    const registration = deferred<Registration>();

    page.register.mockImplementationOnce(() => registration.promise);
    const oldError = vi.fn();
    const newError = vi.fn();
    const old = page.mount(oldError);

    page.roster({ ...row, status: question });
    await setImmediate();
    page.roster();

    if (remount) {
      old.unmount();
      page.mount(newError);
    }

    page.roster({ ...row, pendingNotice: ordinary });
    const failure = new Error("Registration failed");

    registration.reject(failure);
    await setImmediate();
    expect(page.deliveries().at(-1)).toEqual({ keep: ["ordinary"], show: ["ordinary"] });
    if (remount) {
      expect(oldError).not.toHaveBeenCalled();
    } else {
      expect(oldError).toHaveBeenCalledExactlyOnceWith(failure);
    }

    expect(newError).not.toHaveBeenCalled();
  },
);

test("turning notifications off closes cards and suppresses delivery until enabled again", async (): Promise<void> => {
  const page = await fixture();
  const mounted = page.mount();

  page.roster({ ...row, status: question });
  await setImmediate();
  mounted.setEnabled(false);
  page.roster({ ...row, pendingNotice: ordinary });
  page.receive(completion("done"));
  await setImmediate();
  expect(page.posts.at(-1)).toEqual({ type: "clear-all" });
  mounted.setEnabled(true);
  page.roster({ ...row, pendingNotice: ordinary });
  page.roster({ ...row, status: question });
  await setImmediate();
  expect(page.deliveries().flatMap((delivery) => delivery.show)).toEqual(["question", "question"]);
});

test("an enabled mount checks for an update once without registering a worker", async () => {
  const page = await fixture();

  page.mount();
  await setImmediate();
  expect(page.getRegistration).toHaveBeenCalledExactlyOnceWith("/notification-worker/");
  expect(page.update).toHaveBeenCalledOnce();
  expect(page.register).not.toHaveBeenCalled();
  page.roster({ ...row, status: question });
  page.roster({ ...row, pendingNotice: ordinary });
  await setImmediate();
  expect(page.update).toHaveBeenCalledOnce();
});

test("disabled mounts and absent registrations do not attempt an update", async () => {
  const page = await fixture();
  const disabled = page.mount(vi.fn(), false);

  await setImmediate();
  expect(page.update).not.toHaveBeenCalled();
  expect(page.posts).toEqual([{ type: "clear-all" }]);
  disabled.unmount();
  page.getRegistration.mockResolvedValueOnce(undefined);
  const onError = vi.fn();

  page.mount(onError);
  await setImmediate();
  expect(page.update).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
});

test("update and worker failures report their cause to the page", async () => {
  const page = await fixture();
  const failure = new Error("Update download failed");

  page.update.mockRejectedValueOnce(failure);
  const onError = vi.fn();

  page.mount(onError);
  await setImmediate();
  expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
  page.workerError("Error: Notification permission revoked");
  expect(onError).toHaveBeenLastCalledWith(new Error("Error: Notification permission revoked"));
});

test("a redundant installation fails its show and later clears and shows continue", async () => {
  const page = await fixture();
  const installing = Object.assign(new EventTarget(), page.current.active, { state: "installing" });

  page.register.mockResolvedValueOnce({ installing, update: page.update });
  const onError = vi.fn();

  page.mount(onError);
  page.roster({ ...row, status: question });
  await setImmediate();
  expect(page.deliveries()).toEqual([]);
  installing.state = "redundant";
  installing.dispatchEvent(new Event("statechange"));
  page.roster();
  page.roster({ ...row, pendingNotice: ordinary });
  await setImmediate();

  expect(onError).toHaveBeenCalledExactlyOnceWith(
    new Error("Notification worker failed to install"),
  );

  expect(page.deliveries()).toEqual([
    { keep: [], show: [] },
    { keep: ["ordinary"], show: ["ordinary"] },
  ]);
});

test("a worker update lost to the network retries after recovery without a banner", async () => {
  const page = await fixture();

  page.update.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  const errors = vi.fn();

  page.mount(errors);
  await setImmediate();
  expect(errors).not.toHaveBeenCalled();
  expect(page.update).toHaveBeenCalledTimes(1);
  page.recovered();
  await setImmediate();
  expect(page.update).toHaveBeenCalledTimes(2);
  expect(errors).not.toHaveBeenCalled();
});

test("a page upgrading a target-only worker sends new cards and clears only to the activated replacement", async () => {
  const page = await fixture();
  const old = vi.fn();

  page.current.active = {
    scriptURL: "https://kiteline.test/notification-worker/sw.js",
    state: "activated",
    postMessage: old,
  };

  page.mount();
  page.roster();
  page.roster({ ...row, pendingNotice: ordinary });
  await setImmediate();
  expect(page.deliveries()).toEqual([]);
  expect(old).not.toHaveBeenCalled();

  const replacement = page.current.installing;

  assert.isDefined(replacement);
  replacement.state = "activated";
  page.current.active = replacement;
  page.current.installing = undefined;
  replacement.dispatchEvent(new Event("statechange"));
  await setImmediate();

  expect(page.deliveries()).toEqual([
    { keep: [], show: [] },
    { keep: ["ordinary"], show: ["ordinary"] },
  ]);

  expect(old).not.toHaveBeenCalled();
});
