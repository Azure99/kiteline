const terminalKey = (report) =>
  JSON.stringify([report.deviceId, report.workspaceId, report.sessionId]);

// Keep workbench routes in sync with parseRoute in src/lib/navigation.ts.
const isWorkbench = (client) => {
  const path = new URL(client.url).pathname;

  return path === "/" || path === "/tasks" || path === "/devices" || path.startsWith("/devices/");
};

async function receive(message) {
  const notifications = await self.registration.getNotifications();

  if (message.type === "clear-all") {
    for (const notification of notifications) {
      notification.close();
    }

    return;
  }

  // Ignore single-card messages from pages left open during an upgrade.
  if (message.type !== "sync") {
    return;
  }

  const keep = new Set(message.keep);
  const existing = new Set();

  for (const notification of notifications) {
    const { noticeId, once } = notification.data;

    if (once || keep.has(noticeId)) {
      existing.add(noticeId);
    } else {
      notification.close();
    }
  }

  const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });

  if (pages.some((client) => isWorkbench(client) && client.visibilityState === "visible")) {
    return;
  }

  for (const { report, once, title, body } of message.show) {
    if (!existing.has(report.noticeId)) {
      await self.registration.showNotification(title, {
        body,
        data: { ...report, once },
        tag: terminalKey(report),
        renotify: true,
        silent: true,
      });
    }
  }
}

let receiving = Promise.resolve();

self.addEventListener("message", (event) => {
  receiving = receiving
    .then(() => receive(event.data))
    .catch((error) => {
      event.source.postMessage({ type: "notification-error", error: String(error) });
    });

  event.waitUntil(receiving);
});

self.addEventListener("notificationclick", (event) => {
  const report = event.notification.data;

  event.notification.close();

  event.waitUntil(
    (async () => {
      const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const page = pages.find(isWorkbench);

      if (page) {
        page.postMessage({ type: "open-terminal", report });
        await page.focus();
      } else {
        await self.clients.openWindow(
          `/devices/${encodeURIComponent(report.deviceId)}/workspaces/${encodeURIComponent(report.workspaceId)}/terminal?session=${encodeURIComponent(report.sessionId)}#notification=${encodeURIComponent(report.noticeId ?? "")}`,
        );
      }
    })(),
  );
});
