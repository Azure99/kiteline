import { afterEach, expect, test, vi } from "vitest";
import { signOutBrowser } from "../src/sign-out";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("an HTTP logout failure propagates without local or notification cleanup", async () => {
  const failure = new TypeError("Logout server is unreachable");
  const registration = vi.fn();

  vi.stubGlobal("navigator", { serviceWorker: { getRegistration: registration } });

  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    throw failure;
  });

  vi.stubGlobal("fetch", fetch);
  const clearSession = vi.fn();

  await expect(signOutBrowser(clearSession)).rejects.toMatchObject({
    outcome: "unknown",
    category: "connection",
  });

  expect(fetch).toHaveBeenCalledOnce();

  expect(fetch).toHaveBeenCalledWith(
    expect.stringMatching(/^\/api\/logout\?/),
    expect.objectContaining({ method: "POST" }),
  );

  expect(registration).not.toHaveBeenCalled();
  expect(clearSession).not.toHaveBeenCalled();
});

test("notification cleanup failure is diagnosed after logout and the local cleanup callback", async () => {
  const failure = new Error("Notification registration is unavailable");
  const deliveries: string[] = [];

  vi.stubGlobal("navigator", {
    serviceWorker: {
      getRegistration: async () => {
        deliveries.push("notifications");
        throw failure;
      },
    },
  });

  const fetch = vi.fn<typeof globalThis.fetch>(async (_path, options) => {
    expect(options?.method).toBe("POST");
    deliveries.push("logout");

    return Response.json({});
  });

  vi.stubGlobal("fetch", fetch);
  const diagnose = vi.spyOn(console, "error").mockImplementation(() => {});

  const clearSession = vi.fn(() => {
    deliveries.push("session-cleared");
  });

  await signOutBrowser(clearSession);
  expect(fetch).toHaveBeenCalledOnce();

  expect(fetch).toHaveBeenCalledWith(
    expect.stringMatching(/^\/api\/logout\?/),
    expect.objectContaining({ method: "POST" }),
  );

  expect(deliveries).toEqual(["logout", "session-cleared", "notifications"]);
  expect(clearSession).toHaveBeenCalledOnce();

  expect(diagnose).toHaveBeenCalledExactlyOnceWith(
    "Failed to close system notifications after logout",
    failure,
  );
});

test("a successful logout invokes the local cleanup callback before closing notifications", async () => {
  const deliveries: string[] = [];

  vi.stubGlobal("navigator", {
    serviceWorker: {
      getRegistration: async () => ({
        active: {
          postMessage: (message: { type: string }) => deliveries.push(message.type),
        },
      }),
    },
  });

  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () => {
      deliveries.push("logout");

      return Response.json({});
    }),
  );

  await signOutBrowser(() => deliveries.push("session-cleared"));
  expect(deliveries).toEqual(["logout", "session-cleared", "clear-all"]);
});
