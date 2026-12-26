import { type BrowserEvent, type TerminalNotice } from "@kiteline/shared/protocol";
import { once } from "node:events";
import { request } from "node:http";
import { afterEach, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import { apiFixture, webPath } from "./fixture.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) {
    await close();
  }
});

async function fixture() {
  const f = await apiFixture();

  cleanups.push(f.close);

  return { ...f, cookie: `kiteline_session_http=${f.store.createLogin(60_000).token}` };
}

async function browser(origin: string, headers: Record<string, string>) {
  const socket = new WebSocket(origin.replace("http:", "ws:") + webPath("/api/events"), {
    headers: { origin, ...headers },
  });

  const events: BrowserEvent[] = [];

  socket.on("message", (data) => events.push(JSON.parse(data.toString())));
  await expect.poll(() => events.some((event) => event.type === "notices.reset")).toBe(true);

  return { socket, events };
}

const reports = (events: BrowserEvent[]) =>
  events.filter((event) => event.type === "terminal.notice");

const cleared = (events: BrowserEvent[]) =>
  events.filter((event) => event.type === "notice.cleared");

function report(socket: WebSocket, body: string, sessionId = "x", state?: TerminalNotice["state"]) {
  socket.send(
    JSON.stringify({
      type: "terminal.notice",
      workspaceId: "work",
      sessionId,
      name: sessionId,
      notice: { title: "", body, state },
    }),
  );
}

test("new connections and explicit sync receive only the latest permitted reports with stable IDs", async () => {
  const f = await fixture();
  const first = await f.device("First");
  const second = await f.device("Second");
  const live = await browser(f.origin, { cookie: f.cookie });

  report(first.socket, "old");
  report(first.socket, "latest");
  report(first.socket, "other session", "y");
  report(second.socket, "other device");
  await expect.poll(() => reports(live.events)).toHaveLength(4);
  const latest = reports(live.events).filter((event) => event.notice.body !== "old");

  expect(new Set(reports(live.events).map((event) => event.noticeId)).size).toBe(4);
  expect(latest.every((event) => event.receivedAt > 0)).toBe(true);
  const restored = await browser(f.origin, { cookie: f.cookie });

  await expect.poll(() => reports(restored.events)).toHaveLength(3);
  expect(reports(restored.events)).toEqual(expect.arrayContaining(latest));

  const token = f.store.createCredential("First only", [first.deviceId], null).token;
  const restricted = await browser(f.origin, { authorization: `Bearer ${token}` });
  const permitted = latest.filter((event) => event.deviceId === first.deviceId);

  await expect.poll(() => reports(restricted.events)).toEqual(permitted);
  restricted.events.length = 0;
  restricted.socket.send(JSON.stringify({ type: "notices.sync" }));
  await expect.poll(() => reports(restricted.events)).toEqual(permitted);
  expect(restricted.events[0]).toEqual({ type: "notices.reset" });
});

test("all notice states stream with ordered receipt times while only ordinary and blocked reports replay", async () => {
  const f = await fixture();
  const peer = await f.device();
  const live = await browser(f.origin, { cookie: f.cookie });
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);

  try {
    report(peer.socket, "ordinary", "ordinary");
    report(peer.socket, "blocked", "blocked", "blocked");
    report(peer.socket, "done", "blocked", "done");
    await expect.poll(() => reports(live.events)).toHaveLength(3);
    clock.mockReturnValue(now - 1);
    report(peer.socket, "error", "ordinary", "error");
    await expect.poll(() => reports(live.events)).toHaveLength(4);
    const received = reports(live.events);

    expect(received.map((event) => event.notice.state)).toEqual([
      undefined,
      "blocked",
      "done",
      "error",
    ]);

    expect(new Set(received.map((event) => event.noticeId)).size).toBe(4);
    expect(received.map((event) => event.receivedAt)).toEqual([now, now + 1, now + 2, now + 3]);
    const restored = await browser(f.origin, { cookie: f.cookie });

    await expect.poll(() => reports(restored.events)).toEqual(received.slice(0, 2));
    restored.events.length = 0;
    restored.socket.send(JSON.stringify({ type: "notices.sync" }));
    await expect.poll(() => reports(restored.events)).toEqual(received.slice(0, 2));
  } finally {
    clock.mockRestore();
  }
});

test("a program state outside the notice states closes the agent connection", async () => {
  const f = await fixture();
  const peer = await f.device();
  const closed = once(peer.socket, "close");

  peer.socket.send(
    JSON.stringify({
      type: "terminal.notice",
      workspaceId: "work",
      sessionId: "x",
      name: "Shell",
      notice: { title: "", body: "", state: "working" },
    }),
  );

  expect((await closed)[0]).toBe(1008);
});

test("an activation in flight cannot clear a replacement report on any client", async () => {
  const f = await fixture();
  const peer = await f.device();
  const other = await f.device("Other");
  const a = await browser(f.origin, { cookie: f.cookie });
  const b = await browser(f.origin, { cookie: f.cookie });
  const token = f.store.createCredential("Other only", [other.deviceId], null).token;
  const restricted = await browser(f.origin, { authorization: `Bearer ${token}` });

  report(peer.socket, "before");
  await expect.poll(() => reports(a.events)).toHaveLength(1);
  const path = `/api/devices/${peer.deviceId}/notices/activate`;
  const target = { workspaceId: "work", sessionId: "x" };
  const original = reports(a.events)[0]!;
  const body = JSON.stringify({ ...target, noticeId: original.noticeId });

  const denied = await fetch(f.origin + webPath(path), {
    method: "POST",
    headers: {
      origin: f.origin,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body,
  });

  expect(denied.status).toBe(403);
  expect(cleared(a.events)).toEqual([]);
  expect((await f.call(path, "POST", target, f.cookie)).status).toBe(400);

  // Keep the real HTTP body incomplete so a newer report arrives before activation is processed.
  const activation = request(f.origin + webPath(path), {
    method: "POST",
    headers: {
      origin: f.origin,
      cookie: f.cookie,
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
    },
  });

  const response = once(activation, "response");

  activation.write(body.slice(0, -1));
  report(peer.socket, original.notice.body, target.sessionId, "blocked");
  await expect.poll(() => reports(a.events)).toHaveLength(2);
  expect(cleared(a.events)).toEqual([]);
  const current = reports(a.events)[1]!;

  activation.end(body.slice(-1));
  const [reply] = await response;

  reply.resume();
  expect(reply.statusCode).toBe(200);
  const reopened = await browser(f.origin, { cookie: f.cookie });

  await expect.poll(() => reports(reopened.events)).toEqual([current]);
  expect(cleared(a.events)).toEqual([]);
  expect(cleared(b.events)).toEqual([]);

  const activationOfCurrent = await f.call(
    path,
    "POST",
    { ...target, noticeId: current.noticeId },
    f.cookie,
  );

  expect(activationOfCurrent.status).toBe(200);
  report(peer.socket, "after activation");

  const expected = {
    type: "notice.cleared",
    deviceId: peer.deviceId,
    workspaceId: "work",
    sessionId: "x",
    noticeId: current.noticeId,
  };

  await expect.poll(() => cleared(a.events)).toEqual([expected]);
  await expect.poll(() => cleared(b.events)).toEqual([expected]);
  expect(reports(restricted.events)).toEqual([]);
  expect(cleared(restricted.events)).toEqual([]);

  await expect.poll(() => reports(a.events)).toHaveLength(3);
  const newest = reports(a.events)[2]!;

  expect(newest.noticeId).not.toBe(current.noticeId);
  const restored = await browser(f.origin, { cookie: f.cookie });

  await expect.poll(() => reports(restored.events)).toEqual([newest]);
  expect(cleared(a.events)).toEqual([expected]);
});

test("session updates and disconnect retain history, while deleting a device removes its reports", async () => {
  const f = await fixture();
  const peer = await f.device();
  const live = await browser(f.origin, { cookie: f.cookie });

  report(peer.socket, "historical report");
  await expect.poll(() => reports(live.events)).toHaveLength(1);
  const historical = reports(live.events)[0]!;

  peer.socket.send(JSON.stringify({ type: "sessions.ready" }));

  peer.socket.send(
    JSON.stringify({
      type: "sessions.changed",
      workspaceId: "work",
      sessionId: "source",
      info: null,
    }),
  );

  peer.socket.close();
  await expect.poll(() => f.app.connections.devices()[0]!.status).toBe("offline");
  const restored = await browser(f.origin, { cookie: f.cookie });

  await expect.poll(() => reports(restored.events)).toEqual([historical]);

  expect(
    (await f.call(`/api/devices/${peer.deviceId}`, "DELETE", undefined, f.cookie)).status,
  ).toBe(200);

  await expect
    .poll(() => cleared(restored.events).map((event) => event.noticeId))
    .toEqual([historical.noticeId]);

  const afterDelete = await browser(f.origin, { cookie: f.cookie });

  expect(reports(afterDelete.events)).toEqual([]);
});
