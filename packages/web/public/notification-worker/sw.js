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

  const report = message.report;
  const tag = terminalKey(report);

  if (message.type === "clear") {
    for (const notification of notifications) {
      // Older pages also send a target-only clear after HTTP success.
      if (
        report.noticeId &&
        notification.tag === tag &&
        notification.data.noticeId === report.noticeId
      ) {
        notification.close();
      }
    }

    return;
  }

  const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });

  if (pages.some((client) => isWorkbench(client) && client.visibilityState === "visible")) {
    return;
  }

  const current = notifications.find((notification) => notification.tag === tag);

  if (current && current.data.receivedAt >= report.receivedAt) {
    return;
  }

  await self.registration.showNotification(message.title, {
    body: message.body,
    data: report,
    tag,
    renotify: true,
    silent: true,
  });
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
          `/devices/${encodeURIComponent(report.deviceId)}/workspaces/${encodeURIComponent(report.workspaceId)}/terminal?session=${encodeURIComponent(report.sessionId)}#notification`,
        );
      }
    })(),
  );
});
