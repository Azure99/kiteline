import {
  type BrowserEvent,
  type SessionRow,
  type SessionRoster,
  type TerminalNotice,
  type TerminalReport,
} from "@kiteline/shared/protocol";
import { once } from "node:events";
import { request } from "node:http";
import { afterEach, assert, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import { agentPath, apiFixture, hello, webPath } from "./fixture.js";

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
  await expect.poll(() => events.some((event) => event.type === "devices.changed")).toBe(true);

  return {
    socket,
    events,
    roster(deviceId: string): SessionRoster | undefined {
      const latest = events.findLast((event) => event.type === "devices.changed");

      return latest?.devices.find((device) => device.id === deviceId)?.roster;
    },
    changes() {
      return events.filter((event) => event.type === "sessions.changed");
    },
  };
}

function report(
  socket: WebSocket,
  body: string,
  sessionId = "x",
  state?: TerminalNotice["state"],
): TerminalReport {
  const noticeId = crypto.randomUUID();
  const reportedAt = Date.now();

  socket.send(
    JSON.stringify({
      type: "terminal.notice",
      noticeId,
      reportedAt,
      workspaceId: "work",
      sessionId,
      name: sessionId,
      notice: { title: "", body, state },
    }),
  );

  return { title: "", body, state: state ?? "notice", reportId: noticeId, receivedAt: reportedAt };
}

const reports = (events: BrowserEvent[]) =>
  events.filter((event) => event.type === "terminal.notice");

const cleared = (events: BrowserEvent[]) =>
  events.filter((event) => event.type === "notice.cleared");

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
      noticeId: crypto.randomUUID(),
      reportedAt: Date.now(),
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

  peer.socket.send(
    JSON.stringify({
      type: "sessions.changed",
      workspaceId: "work",
      sessionId: "x",
      info: { name: "Shell", state: "running", webStatus: "available" },
    }),
  );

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

test("views follow the current report across clients without activating a pending notice", async () => {
  const server = await fixture();
  const peer = await server.device();
  const other = await server.device("Other");
  const allowed = await browser(server.origin, { cookie: server.cookie });
  const limited = server.store.createCredential("Other only", [other.deviceId], null).token;
  const denied = await browser(server.origin, { authorization: `Bearer ${limited}` });
  const target = { workspaceId: "work", sessionId: "x" };
  const basePath = `/api/devices/${peer.deviceId}`;
  const viewPath = basePath + "/sessions/view";

  const row = (): SessionRow | undefined =>
    server.app.connections.roster(peer.deviceId).sessions?.[0];

  const info = { name: "Shell", state: "running", webStatus: "available" };

  const sendInfo = (status?: TerminalReport): void =>
    peer.socket.send(
      JSON.stringify({
        type: "sessions.changed",
        ...target,
        info: { ...info, status },
      }),
    );

  sendInfo();
  peer.socket.send(JSON.stringify({ type: "sessions.ready" }));
  const ordinary = report(peer.socket, "Please review");

  await expect.poll(() => row()?.pendingNotice).toEqual(ordinary);
  const view = { ...target, reportIds: [ordinary.reportId], viewed: "visited" };

  expect(row()?.status).toBeUndefined();
  expect(row()?.reminder).toBe("notice");

  expect(row()?.pendingNotice).toMatchObject({
    reportId: ordinary.reportId,
    receivedAt: ordinary.receivedAt,
    body: "Please review",
    state: "notice",
  });

  const deniedView = await fetch(server.origin + webPath(viewPath), {
    method: "POST",
    headers: {
      origin: server.origin,
      authorization: `Bearer ${limited}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(view),
  });

  expect(deniedView.status).toBe(403);

  expect(
    (await server.call(viewPath, "POST", { ...view, workspaceId: "elsewhere" }, server.cookie))
      .status,
  ).toBe(200);

  expect(row()?.viewed).toBeUndefined();

  const mark = async (options: typeof view) => {
    const response = await server.call(viewPath, "POST", options, server.cookie);

    expect(response.status).toBe(200);
  };

  await mark({ ...view, viewed: "seen" });
  expect(row()?.viewed).toBe("seen");
  await mark(view);
  await mark({ ...view, viewed: "seen" });
  expect(row()?.viewed).toBe("visited");

  await expect.poll(() => allowed.changes().at(-1)?.info?.viewed).toBe("visited");
  expect(denied.changes()).toEqual([]);

  const blocked: TerminalReport = {
    state: "blocked",
    body: "Please review",
    title: "",
    programId: "child",
    receivedAt: ordinary.receivedAt,
    reportId: crypto.randomUUID(),
  };

  sendInfo(blocked);
  await expect.poll(() => row()?.status).toEqual(blocked);
  expect(row()?.programVisited).toBeUndefined();
  await mark(view);
  expect(row()?.viewed).toBeUndefined();

  const id = "read-worker";

  const pending = server.call(
    basePath + "/rpc",
    "POST",
    {
      id,
      method: "sessions.list",
      params: { workspaceId: target.workspaceId },
    },
    server.cookie,
  );

  await expect.poll(() => peer.messages.some((message) => message.id === id)).toBe(true);

  const session = {
    ...info,
    status: blocked,
    id: target.sessionId,
    workspaceId: target.workspaceId,
    historyLines: 1000,
    createdAt: new Date().toISOString(),
  };

  peer.socket.send(
    JSON.stringify({
      type: "rpc.result",
      reply: { id, outcome: "succeeded", result: { sessions: [session], ended: [] } },
    }),
  );

  const reply = await (await pending).json();

  expect(reply).toMatchObject({
    result: {
      sessions: [
        {
          status: blocked,
          pendingNotice: { reportId: ordinary.reportId, state: "notice" },
        },
      ],
    },
  });

  sendInfo();
  await expect.poll(() => row()?.viewed).toBe("visited");
  expect(row()?.pendingNotice?.reportId).toBe(ordinary.reportId);
  expect(row()?.reminder).toBeUndefined();

  await server.call(
    basePath + "/notices/activate",
    "POST",
    { ...target, noticeId: ordinary.reportId },
    server.cookie,
  );

  expect(row()?.status).toBeUndefined();
  expect(row()?.viewed).toBeUndefined();
});

test("an independent notice refreshes a visited question without replacing it", async () => {
  const server = await fixture();
  const peer = await server.device();
  const observer = await browser(server.origin, { cookie: server.cookie });
  const target = { workspaceId: "work", sessionId: "x" };

  const status: TerminalReport = {
    state: "blocked",
    title: "",
    body: "Approve?",
    programId: "",
    reportId: crypto.randomUUID(),
    receivedAt: Date.now(),
  };

  peer.socket.send(
    JSON.stringify({
      type: "sessions.changed",
      ...target,
      info: { name: "Review", state: "running", webStatus: "available", status },
    }),
  );

  peer.socket.send(JSON.stringify({ type: "sessions.ready" }));
  const path = `/api/devices/${peer.deviceId}`;

  const row = (): SessionRow | undefined =>
    server.app.connections.roster(peer.deviceId).sessions?.[0];

  const mark = async (viewed: "seen" | "visited", pendingNoticeId?: string): Promise<void> => {
    const reportIds = pendingNoticeId ? [status.reportId, pendingNoticeId] : [status.reportId];
    const body = { ...target, reportIds, viewed };
    const response = await server.call(path + "/sessions/view", "POST", body, server.cookie);

    expect(response.status).toBe(200);
  };

  await expect.poll(() => row()?.status).toEqual(status);
  await mark("visited");
  expect(row()?.viewed).toBe("visited");

  const first = report(peer.socket, "Check the plan").reportId;

  await expect.poll(() => observer.changes().at(-1)?.info?.pendingNotice?.reportId).toBe(first);
  expect(row()?.programVisited).toBe(true);
  expect(row()).toMatchObject({ status, pendingNotice: { reportId: first }, reminder: "blocked" });
  expect(row()?.viewed).toBeUndefined();
  await mark("visited");
  expect(row()?.viewed).toBeUndefined();
  await mark("seen", first);
  expect(row()?.viewed).toBe("seen");

  const second = report(peer.socket, "Check the revised plan").reportId;

  await expect.poll(() => observer.changes().at(-1)?.info?.pendingNotice?.reportId).toBe(second);
  await mark("visited", first);
  expect(row()?.viewed).toBeUndefined();
  await mark("visited", second);
  await mark("seen", second);

  expect(row()).toMatchObject({
    status,
    pendingNotice: { reportId: second },
    reminder: "blocked",
    viewed: "visited",
  });

  await server.call(
    path + "/notices/activate",
    "POST",
    { ...target, noticeId: second },
    server.cookie,
  );

  expect(row()).toMatchObject({ status, viewed: "visited", programVisited: true });
  expect(row()?.pendingNotice).toBeUndefined();
});

test("disconnect preserves the last complete roster until the device confirms retention or eviction", async () => {
  const server = await fixture();
  const peer = await server.device();
  const observer = await browser(server.origin, { cookie: server.cookie });
  const roster = (): SessionRoster => server.app.connections.roster(peer.deviceId);
  const session = { type: "sessions.changed", workspaceId: "work", sessionId: "x" };
  const live = { ...session, info: { name: "Shell", state: "running", webStatus: "available" } };

  expect(roster().sessions).toBeUndefined();
  peer.socket.send(JSON.stringify(live));
  peer.socket.send(JSON.stringify({ type: "sessions.ready" }));
  const notice = report(peer.socket, "Last notice");

  await expect.poll(() => roster().sessions?.at(0)?.pendingNotice).toEqual(notice);

  const ended = {
    id: session.sessionId,
    workspaceId: session.workspaceId,
    name: live.info.name,
    endedAt: Date.now(),
    explicit: false,
    exitCode: null,
    lastNotice: roster().sessions?.[0]?.pendingNotice,
  };

  peer.socket.send(JSON.stringify({ ...session, info: null, ended }));
  await expect.poll(() => roster().ended).toEqual([{ ...ended, pendingNotice: ended.lastNotice }]);
  peer.socket.close();
  await expect.poll(() => roster().stale).toBe(true);
  expect(roster()).toMatchObject({ sessions: [], ended: [ended] });

  const replacement = new WebSocket(server.origin.replace("http:", "ws:") + agentPath, {
    headers: { authorization: `Bearer ${peer.deviceToken}` },
  });

  await once(replacement, "open");
  replacement.send(JSON.stringify(hello()));
  replacement.send(JSON.stringify({ ...live, workspaceId: "new-work", sessionId: "other" }));
  await expect.poll(() => server.app.connections.devices()[0]?.status).toBe("online");
  expect(roster()).toMatchObject({ stale: true, sessions: [], ended: [ended] });
  expect(observer.roster(peer.deviceId)?.ended?.at(0)?.pendingNotice).toEqual(notice);

  replacement.send(JSON.stringify({ type: "sessions.ready" }));
  await expect.poll(() => roster().stale).toBeUndefined();
  expect(roster()).toMatchObject({ sessions: [{ id: "other" }], ended: [] });

  await expect.poll(() => observer.roster(peer.deviceId)?.ended).toEqual([]);

  replacement.close();
});

test("a card only visits its own reminder and a stale pair cannot visit its replacement", async (): Promise<void> => {
  const server = await fixture();
  const peer = await server.device();
  const target = { workspaceId: "work", sessionId: "review" };
  const path = `/api/devices/${peer.deviceId}/sessions/view`;

  const row = (): SessionRow | undefined =>
    server.app.connections.roster(peer.deviceId).sessions?.at(0);

  const status: TerminalReport = {
    state: "done",
    programId: "",
    reportId: crypto.randomUUID(),
    receivedAt: Date.now(),
    title: "Review",
    body: "Done",
  };

  peer.socket.send(
    JSON.stringify({
      type: "sessions.changed",
      ...target,
      info: { name: "Review", state: "running", webStatus: "available", status },
    }),
  );

  peer.socket.send(JSON.stringify({ type: "sessions.ready" }));
  report(peer.socket, "First", target.sessionId);
  await expect.poll(() => row()?.pendingNotice?.body).toBe("First");
  const first = row()?.pendingNotice;

  assert.isDefined(first);
  expect(row()?.reminder).toBe("done");
  report(peer.socket, "Second", target.sessionId);
  await expect.poll(() => row()?.pendingNotice?.body).toBe("Second");
  const second = row()?.pendingNotice;

  assert.isDefined(second);

  async function visit(reportIds: string[]): Promise<void> {
    const response = await server.call(
      path,
      "POST",
      { ...target, reportIds, viewed: "visited" },
      server.cookie,
    );

    expect(response.status).toBe(200);
  }

  await visit([first.reportId]);
  expect(row()?.reminder).toBe("done");
  await visit([status.reportId, first.reportId]);
  expect(row()?.reminder).toBe("notice");
  expect(row()?.viewed).toBeUndefined();
  await visit([second.reportId]);
  expect(row()?.reminder).toBeUndefined();
  expect(row()).toMatchObject({ status, pendingNotice: second, viewed: "visited" });
});

test("clearing a notice on an offline ended terminal updates the roster and preserves device history", async (): Promise<void> => {
  const server = await fixture();
  const peer = await server.device();
  const observer = await browser(server.origin, { cookie: server.cookie });
  const target = { workspaceId: "work", sessionId: "x" };
  const roster = (): SessionRoster => server.app.connections.roster(peer.deviceId);

  const lastNotice = report(peer.socket, "Review the log");
  const noticeId = lastNotice.reportId;

  const ended = {
    id: target.sessionId,
    workspaceId: target.workspaceId,
    name: "Build",
    endedAt: Date.now(),
    exitCode: 1,
    explicit: false,
    lastNotice,
  };

  peer.socket.send(JSON.stringify({ type: "sessions.changed", ...target, info: null, ended }));
  peer.socket.send(JSON.stringify({ type: "sessions.ready" }));
  await expect.poll(() => roster().ended?.[0]?.pendingNotice).toEqual(ended.lastNotice);
  peer.socket.close();
  await expect.poll(() => roster().stale).toBe(true);
  const before = roster().revision;

  const response = await server.call(
    `/api/devices/${peer.deviceId}/notices/activate`,
    "POST",
    { ...target, noticeId },
    server.cookie,
  );

  expect(response.status).toBe(200);
  expect(roster().revision).toBeGreaterThan(before);
  expect(roster().ended).toEqual([ended]);

  await expect
    .poll(() => observer.events.findLast((event) => event.type === "sessions.changed"))
    .toMatchObject({ ...target, info: null, ended, revision: roster().revision });
});
