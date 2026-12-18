import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { submitAuth } from "../src/lib/auth-request";
import { setLanguagePreference } from "../src/i18n";
import { errorMessage } from "../src/lib/api";

beforeEach(() => vi.stubGlobal("window", new EventTarget()));

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await setLanguagePreference("auto");
});

function credentials() {
  const input = new FormData();

  input.set("password", "password123");
  input.set("setupToken", "setup-token");

  return input;
}

test("login keeps the network cause while setup keeps an unconfirmed result", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
  const loginError = await submitAuth(true, credentials()).catch((error: unknown) => error);

  expect(loginError).toMatchObject({
    code: "io_error",
    outcome: undefined,
    message: "Failed to fetch",
  });

  expect(fetch).toHaveBeenCalledTimes(1);
  const setupError = await submitAuth(false, credentials()).catch((error: unknown) => error);

  expect(setupError).toMatchObject({
    code: "io_error",
    outcome: "unknown",
    message: "No operation result was received",
  });

  expect(fetch).toHaveBeenCalledTimes(2);
});

test.each([
  {
    status: 401,
    code: "unauthenticated",
    message: "Incorrect password",
    summary: "密码不正确。",
  },
  {
    status: 429,
    code: "busy",
    message: "Too many attempts; try again later",
    summary: "资源正忙。",
  },
])("login preserves the $code response", async ({ status, code, message, summary }) => {
  await setLanguagePreference("zh-CN");
  vi.stubGlobal("window", new EventTarget());

  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ error: { code, message } }, { status }),
  );

  const error = await submitAuth(true, credentials()).catch((error: unknown) => error);

  expect(errorMessage(error, { context: "login" })).toBe(`${summary} [${code}] ${message}`);
});
