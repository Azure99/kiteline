import {
  type BrowserEvent,
  type SessionChange,
  type SessionRow,
  type SessionRoster,
  type TerminalNotice,
  type TerminalReport,
} from "@kiteline/shared/protocol";
import { once } from "node:events";
import { request } from "node:http";
import { afterEach, assert, expect, test } from "vitest";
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
    events,
    roster(deviceId: string): SessionRoster | undefined {
      const latest = events.findLast((event) => event.type === "devices.changed");

      return latest?.devices.find((device) => device.id === deviceId)?.roster;
    },
    changes(): SessionChange[] {
      return events.filter((event) => event.type === "sessions.changed");
    },
  };
}

function sendNotice(
  socket: WebSocket,
  body: string,
  { sessionId = "x", state }: { sessionId?: string; state?: TerminalNotice["state"] } = {},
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

function register(socket: WebSocket, sessionIds: string[] = ["x"]): void {
  for (const sessionId of sessionIds) {
    socket.send(
      JSON.stringify({
        type: "sessions.changed",
        workspaceId: "work",
        sessionId,
        info: { name: "Shell", state: "running", webStatus: "available" },
      }),
    );
  }

  socket.send(JSON.stringify({ type: "sessions.ready" }));
}

test("only ordinary notices reach the permitted roster, including those preceding the first list", async (): Promise<void> => {
  const server = await fixture();
  const first = await server.device("First");
  const second = await server.device("Second");
  const live = await browser(server.origin, { cookie: server.cookie });

  sendNotice(first.socket, "old");
  const latest = sendNotice(first.socket, "latest");
  const otherSession = sendNotice(first.socket, "other session", { sessionId: "y" });
  const otherDevice = sendNotice(second.socket, "other device");

  register(first.socket, ["x", "y"]);
  register(second.socket);
  sendNotice(first.socket, "finished", { state: "done" });
  sendNotice(second.socket, "failed", { state: "error" });

  await expect
    .poll(() => live.events.filter((event) => event.type === "terminal.notice"))
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          deviceId: first.deviceId,
          notice: { title: "", body: "finished", state: "done" },
        }),
        expect.objectContaining({
          deviceId: second.deviceId,
          notice: { title: "", body: "failed", state: "error" },
        }),
      ]),
    );

  const restored = await browser(server.origin, { cookie: server.cookie });
  const token = server.store.createCredential("First only", [first.deviceId], null).token;
  const restricted = await browser(server.origin, { authorization: `Bearer ${token}` });

  for (const client of [live, restored, restricted]) {
    const notices = client
      .roster(first.deviceId)
      ?.sessions?.map((session) => session.pendingNotice);

    expect(notices).toEqual([latest, otherSession]);
  }

  expect(restored.roster(second.deviceId)?.sessions?.at(0)?.pendingNotice).toEqual(otherDevice);
  expect(restricted.roster(second.deviceId)).toBeUndefined();
  expect(restored.events.filter((event) => event.type === "terminal.notice")).toEqual([]);
  expect(live.events.filter((event) => event.type === "terminal.notice")).toHaveLength(2);
});

test.each(["working", "blocked"])(
  "a %s status sent as a notice closes the agent connection",
  async (state): Promise<void> => {
    const server = await fixture();
    const peer = await server.device();
    const closed = once(peer.socket, "close");

    peer.socket.send(
      JSON.stringify({
        type: "terminal.notice",
        noticeId: crypto.randomUUID(),
        reportedAt: Date.now(),
        workspaceId: "work",
        sessionId: "x",
        name: "Shell",
        notice: { title: "", body: "", state },
      }),
    );

    const [closeCode] = await closed;

    expect(closeCode).toBe(1008);
  },
);

test("an activation in flight cannot clear a replacement report on any client", async () => {
  const f = await fixture();
  const peer = await f.device();
  const other = await f.device("Other");
  const a = await browser(f.origin, { cookie: f.cookie });
  const b = await browser(f.origin, { cookie: f.cookie });
  const token = f.store.createCredential("Other only", [other.deviceId], null).token;
  const restricted = await browser(f.origin, { authorization: `Bearer ${token}` });

  register(peer.socket);
  const original = sendNotice(peer.socket, "before");

  await expect.poll(() => a.changes().at(-1)?.info?.pendingNotice).toEqual(original);
  const path = `/api/devices/${peer.deviceId}/notices/activate`;
  const target = { workspaceId: "work", sessionId: "x" };
  const body = JSON.stringify({ ...target, noticeId: original.reportId });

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
  expect(a.changes()).toHaveLength(1);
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
  const current = sendNotice(peer.socket, original.body);

  await expect.poll(() => a.changes().at(-1)?.info?.pendingNotice).toEqual(current);

  activation.end(body.slice(-1));
  const [reply] = await response;

  reply.resume();
  expect(reply.statusCode).toBe(200);
  const reopened = await browser(f.origin, { cookie: f.cookie });

  expect(reopened.roster(peer.deviceId)?.sessions?.at(0)?.pendingNotice).toEqual(current);

  const activationOfCurrent = await f.call(
    path,
    "POST",
    { ...target, noticeId: current.reportId },
    f.cookie,
  );

  expect(activationOfCurrent.status).toBe(200);
  const newest = sendNotice(peer.socket, "after activation");

  for (const observer of [a, b]) {
    await expect
      .poll(() => observer.changes().map((event) => event.info?.pendingNotice))
      .toEqual([original, current, undefined, newest]);
  }

  expect(restricted.changes()).toEqual([]);
  const restored = await browser(f.origin, { cookie: f.cookie });

  expect(restored.roster(peer.deviceId)?.sessions?.at(0)?.pendingNotice).toEqual(newest);
});

test("session updates and disconnect retain history, while deleting a device removes its reports", async () => {
  const f = await fixture();
  const peer = await f.device();
  const live = await browser(f.origin, { cookie: f.cookie });

  register(peer.socket);
  const historical = sendNotice(peer.socket, "historical report");

  await expect.poll(() => live.changes().at(-1)?.info?.pendingNotice).toEqual(historical);
  peer.socket.close();
  await expect.poll(() => f.app.connections.devices()[0]!.status).toBe("offline");
  const restored = await browser(f.origin, { cookie: f.cookie });

  expect(restored.roster(peer.deviceId)?.sessions?.at(0)?.pendingNotice).toEqual(historical);

  expect(
    (await f.call(`/api/devices/${peer.deviceId}`, "DELETE", undefined, f.cookie)).status,
  ).toBe(200);

  await expect.poll(() => restored.roster(peer.deviceId)).toBeUndefined();
  const afterDelete = await browser(f.origin, { cookie: f.cookie });

  expect(afterDelete.roster(peer.deviceId)).toBeUndefined();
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
  const ordinary = sendNotice(peer.socket, "Please review");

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

  const first = sendNotice(peer.socket, "Check the plan").reportId;

  await expect.poll(() => observer.changes().at(-1)?.info?.pendingNotice?.reportId).toBe(first);
  expect(row()?.programVisited).toBe(true);
  expect(row()).toMatchObject({ status, pendingNotice: { reportId: first }, reminder: "blocked" });
  expect(row()?.viewed).toBeUndefined();
  await mark("visited");
  expect(row()?.viewed).toBeUndefined();
  await mark("seen", first);
  expect(row()?.viewed).toBe("seen");

  const second = sendNotice(peer.socket, "Check the revised plan").reportId;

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

test.each(["blocked", "error", "done"] as const)(
  "foreground focus on %s leaves only the reports requiring a visit unread",
  async (state): Promise<void> => {
    const server = await fixture();
    const peer = await server.device();
    const target = { workspaceId: "work", sessionId: "x" };
    const path = `/api/devices/${peer.deviceId}/sessions/view`;

    const row = (): SessionRow | undefined =>
      server.app.connections.roster(peer.deviceId).sessions?.[0];

    const status: TerminalReport = {
      state,
      title: "",
      body: state,
      programId: "",
      reportId: crypto.randomUUID(),
      receivedAt: Date.now(),
    };

    const info = { name: "Review", state: "running", webStatus: "available", status };

    peer.socket.send(JSON.stringify({ type: "sessions.changed", ...target, info }));
    peer.socket.send(JSON.stringify({ type: "sessions.ready" }));
    await expect.poll(() => row()?.status).toEqual(status);

    const view = { ...target, reportIds: [status.reportId] };

    const focus = await server.call(path, "POST", { ...view, viewed: "seen" }, server.cookie);

    expect(focus.status).toBe(200);
    expect(row()?.viewed).toBe(state === "done" ? "seen" : undefined);

    const visit = await server.call(path, "POST", { ...view, viewed: "visited" }, server.cookie);

    expect(visit.status).toBe(200);
    expect(row()?.viewed).toBe("visited");
  },
);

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
  const notice = sendNotice(peer.socket, "Last notice");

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
  sendNotice(peer.socket, "First", { sessionId: target.sessionId });
  await expect.poll(() => row()?.pendingNotice?.body).toBe("First");
  const first = row()?.pendingNotice;

  assert.isDefined(first);
  expect(row()?.reminder).toBe("done");
  sendNotice(peer.socket, "Second", { sessionId: target.sessionId });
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

  const lastNotice = sendNotice(peer.socket, "Review the log");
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
