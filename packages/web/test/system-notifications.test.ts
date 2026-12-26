import { setImmediate } from "node:timers/promises";
import type { BrowserEvent, TerminalNotice } from "@kiteline/shared/protocol";
import { afterEach, beforeEach, expect, test, vi, type Mock } from "vitest";

const hooks = vi.hoisted(() => ({ useEffect: vi.fn(), useRef: vi.fn() }));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: hooks.useEffect,
  useEffectEvent: <T>(callback: T) => callback,
  useRef: hooks.useRef,
}));

let mountNotifications: typeof import("../src/terminal/system-notifications").useSystemNotifications;
const target = { deviceId: "device", workspaceId: "workspace", sessionId: "session" };

const notice = (
  noticeId: string,
  receivedAt: number,
  state?: TerminalNotice["state"],
): Extract<BrowserEvent, { type: "terminal.notice" }> => ({
  type: "terminal.notice",
  ...target,
  noticeId,
  receivedAt,
  reportedAt: receivedAt,
  name: "Terminal",
  notice: { title: noticeId, body: "Server notification", state },
});

const cleared = { type: "notice.cleared", ...target, noticeId: "N1" } satisfies BrowserEvent;

type WorkerMessage =
  | { type: "clear-all" }
  | { type: "clear" | "notice"; report: { noticeId?: string } };

interface Registration {
  active?: { postMessage(message: WorkerMessage): void };
  installing?: EventTarget & { state: string };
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

  ({ useSystemNotifications: mountNotifications } = await import(
    "../src/terminal/system-notifications"
  ));
});

afterEach(() => {
  for (const unmount of unmounts.splice(0)) {
    unmount();
  }

  vi.unstubAllGlobals();
});

function fixture(): {
  current: Registration;
  update: Mock<() => Promise<void>>;
  register: Mock<() => Promise<Registration>>;
  getRegistration: Mock<() => Promise<Registration | undefined>>;
  deliveries: () => (string | undefined)[][];
  mount(
    onError?: Mock<(cause: unknown) => void>,
    enabled?: boolean,
  ): { unmount: () => void; setEnabled: (next: boolean) => void };
  recovered(): void;
  receive(message: BrowserEvent): void;
  workerError(message: string): void;
} {
  const posts: WorkerMessage[] = [];
  const update = vi.fn(async () => {});

  const current: Registration = {
    active: { postMessage: (message) => posts.push(message) },
    update,
  };

  const register = vi.fn(async () => current);
  const getRegistration = vi.fn(async (): Promise<Registration | undefined> => current);
  const browser = new EventTarget();
  const serviceWorker = Object.assign(new EventTarget(), { register, getRegistration });

  vi.stubGlobal("window", browser);
  vi.stubGlobal("navigator", { serviceWorker });

  return {
    current,
    update,
    register,
    getRegistration,
    deliveries: () =>
      posts.map((message) =>
        message.type === "clear-all" ? [message.type] : [message.type, message.report.noticeId],
      ),
    mount(onError = vi.fn(), enabled = true) {
      const seen = { current: new Map<string, string>() };
      let cleanup: (() => void) | undefined;

      const unmount = () => {
        cleanup?.();
        cleanup = undefined;
      };

      const setEnabled = (next: boolean) => {
        unmount();
        hooks.useRef.mockReturnValueOnce(seen);
        mountNotifications(next, [], onError);
        cleanup = hooks.useEffect.mock.lastCall![0]();
      };

      setEnabled(enabled);
      unmounts.push(unmount);

      return { unmount, setEnabled };
    },
    recovered() {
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

test("a remount keeps an old queued clear before the new notice and cancels the old show", async () => {
  const page = fixture();
  const registration = deferred<Registration>();

  page.register.mockImplementation(() => registration.promise);
  const oldError = vi.fn();
  const newError = vi.fn();
  const old = page.mount(oldError);

  page.receive(notice("N1", 1));
  page.receive(cleared);
  await setImmediate();

  old.unmount();
  page.mount(newError);
  page.receive(notice("N2", 2));
  await setImmediate();
  expect(page.deliveries()).toEqual([]);

  registration.resolve(page.current);
  await setImmediate();

  expect(page.deliveries()).toEqual([
    ["clear", "N1"],
    ["notice", "N2"],
  ]);

  expect(oldError).not.toHaveBeenCalled();
  expect(newError).not.toHaveBeenCalled();
});

test("a remount waits for an old clear already awaiting getRegistration", async () => {
  const page = fixture();
  const registration = deferred<Registration>();
  const old = page.mount();

  await setImmediate();
  page.getRegistration.mockImplementationOnce(() => registration.promise);
  page.receive(cleared);
  await setImmediate();

  old.unmount();
  page.mount();
  page.receive(notice("N2", 2));
  await setImmediate();
  expect(page.deliveries()).toEqual([]);

  registration.resolve(page.current);
  await setImmediate();

  expect(page.deliveries()).toEqual([
    ["clear", "N1"],
    ["notice", "N2"],
  ]);
});

test.each([false, true])(
  "a failed registration continues delivery and reports only to its subscribed instance (remount=%s)",
  async (remount) => {
    const page = fixture();
    const registration = deferred<Registration>();

    page.register.mockImplementationOnce(() => registration.promise);
    const oldError = vi.fn();
    const newError = vi.fn();
    const old = page.mount(oldError);

    page.receive(notice("N1", 1));
    page.receive(cleared);
    await setImmediate();
    if (remount) {
      old.unmount();
      page.mount(newError);
    }

    page.receive(notice("N2", 2));

    const failure = new Error("Registration failed");

    registration.reject(failure);
    await setImmediate();

    expect(page.deliveries()).toEqual([
      ["clear", "N1"],
      ["notice", "N2"],
    ]);

    if (remount) {
      expect(oldError).not.toHaveBeenCalled();
    } else {
      expect(oldError).toHaveBeenCalledExactlyOnceWith(failure);
    }

    expect(newError).not.toHaveBeenCalled();
  },
);

test.each([undefined, "blocked"] as const)(
  "a replayed %s report stays deduplicated across live completion and error reports",
  async (state) => {
    const page = fixture();

    page.mount();
    page.receive(notice("N1", 1, state));
    page.receive({ type: "notices.reset" });
    page.receive(notice("N1", 1, state));
    for (const live of ["done", "error"] as const) {
      page.receive(notice(live, 2, live));
      page.receive(notice(live, 2, live));
      page.receive(notice("N1", 1, state));
    }

    await setImmediate();

    expect(page.deliveries()).toEqual([
      ["notice", "N1"],
      ["notice", "done"],
      ["notice", "done"],
      ["notice", "error"],
      ["notice", "error"],
    ]);
  },
);

test("turning notifications off closes cards and suppresses delivery until enabled again", async () => {
  const page = fixture();
  const mounted = page.mount();

  page.receive(notice("N1", 1));
  await setImmediate();
  mounted.setEnabled(false);
  page.receive(notice("N2", 2));
  page.receive(notice("D1", 3, "done"));
  await setImmediate();
  expect(page.deliveries()).toEqual([["notice", "N1"], ["clear-all"]]);
  mounted.setEnabled(true);
  page.receive(notice("N2", 2));
  page.receive(notice("N3", 4));
  await setImmediate();
  expect(page.deliveries()).toEqual([["notice", "N1"], ["clear-all"], ["notice", "N3"]]);
});

test("an enabled mount checks for an update once without registering a worker", async () => {
  const page = fixture();

  page.mount();
  await setImmediate();
  expect(page.getRegistration).toHaveBeenCalledExactlyOnceWith("/notification-worker/");
  expect(page.update).toHaveBeenCalledOnce();
  expect(page.register).not.toHaveBeenCalled();
  page.receive(notice("N1", 1));
  page.receive(notice("N2", 2));
  await setImmediate();
  expect(page.update).toHaveBeenCalledOnce();
});

test("disabled mounts and absent registrations do not attempt an update", async () => {
  const page = fixture();
  const disabled = page.mount(vi.fn(), false);

  await setImmediate();
  expect(page.update).not.toHaveBeenCalled();
  expect(page.deliveries()).toEqual([["clear-all"]]);
  disabled.unmount();
  page.getRegistration.mockResolvedValueOnce(undefined);
  const onError = vi.fn();

  page.mount(onError);
  await setImmediate();
  expect(page.update).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
});

test("update and worker failures report their cause to the page", async () => {
  const page = fixture();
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
  const page = fixture();
  const installing = Object.assign(new EventTarget(), { state: "installing" });

  page.register.mockResolvedValueOnce({ installing, update: page.update });
  const onError = vi.fn();

  page.mount(onError);
  page.receive(notice("N1", 1));
  await setImmediate();
  expect(page.deliveries()).toEqual([]);
  installing.state = "redundant";
  installing.dispatchEvent(new Event("statechange"));
  page.receive(cleared);
  page.receive(notice("N2", 2));
  await setImmediate();

  expect(onError).toHaveBeenCalledExactlyOnceWith(
    new Error("Notification worker failed to install"),
  );

  expect(page.deliveries()).toEqual([
    ["clear", "N1"],
    ["notice", "N2"],
  ]);
});

test("a worker update lost to the network retries after recovery without a banner", async () => {
  const page = fixture();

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
