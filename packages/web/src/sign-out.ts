import { post } from "./lib/api";
import { closeSystemNotifications } from "./terminal/system-notifications";

export async function signOutBrowser(clearSession: () => void): Promise<void> {
  await post("/api/logout");
  clearSession();
  try {
    await closeSystemNotifications();
  } catch (error) {
    console.error("Failed to close system notifications after logout", error);
  }
}
