import { limits } from "@kiteline/shared/protocol";
import { api, ApiError, post } from "./api";

export function submitAuth(initialized: boolean, input: FormData) {
  return post(
    initialized ? "/api/login" : "/api/setup",
    { password: input.get("password"), setupToken: input.get("setupToken") },
    undefined,
    initialized ? "read-error" : undefined,
  );
}

export function recoveryGuide(version: string, language: string): string {
  const chinese = language.startsWith("zh");

  return `https://github.com/Azure99/kiteline/blob/v${version}/docs/guide/server${chinese ? "" : ".en"}.md#${chinese ? "重置初始化-token-与密码" : "reset-the-setup-token-or-password"}`;
}

export async function readAuthentication<T>(path: "/api/session" | "/api/bootstrap"): Promise<T> {
  const controller = new AbortController();

  const timeout = setTimeout(() => {
    const error = new ApiError("timeout", "Authentication state request timed out");

    error.category = "connection";
    controller.abort(error);
  }, limits.interactionTimeout);

  try {
    return await api<T>(path, { signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}
