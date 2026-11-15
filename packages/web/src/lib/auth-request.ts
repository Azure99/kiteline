import { post } from "./api";

export function submitAuth(initialized: boolean, input: FormData) {
  return post(
    initialized ? "/api/login" : "/api/setup",
    { password: input.get("password"), setupToken: input.get("setupToken") },
    undefined,
    initialized ? "read-error" : undefined,
  );
}
