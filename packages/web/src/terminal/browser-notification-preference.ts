import { useSyncExternalStore } from "react";
import { enableSystemNotifications } from "./system-notifications";

const storageKey = "kiteline.browser-notifications";
let enabled: boolean;

try {
  enabled = localStorage.getItem(storageKey) === "true";
} catch {
  enabled = false;
}

const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) {
    listener();
  }
}

function publish(next: boolean) {
  enabled = next;
  notify();
}

function subscribe(listener: () => void) {
  listeners.add(listener);

  return () => void listeners.delete(listener);
}

function permission() {
  return window.Notification?.permission ?? "unsupported";
}

async function observePermission() {
  try {
    const status = await navigator.permissions?.query({ name: "notifications" });

    status?.addEventListener("change", notify);
  } catch {
    // Permission observation is optional; Notification.permission remains authoritative.
  }
}

void observePermission();

export async function setBrowserNotificationsEnabled(enabled: boolean) {
  if (enabled) {
    await enableSystemNotifications();
  }

  localStorage.setItem(storageKey, String(enabled));
  publish(enabled);
}

window.addEventListener("storage", (event) => {
  if (event.storageArea !== localStorage || (event.key !== storageKey && event.key !== null)) {
    return;
  }

  publish(event.newValue === "true");
});

export function useBrowserNotificationPreference() {
  const current = useSyncExternalStore(subscribe, () => enabled);
  const currentPermission = useSyncExternalStore(subscribe, permission);
  const available = !!navigator.serviceWorker && !!window.Notification;

  return {
    enabled: current && currentPermission === "granted" && available,
    available,
  };
}
