import { serveRpc, succeed, type RpcRequest } from "./support/rpc-http";
import type { ServerResponse } from "node:http";
import { afterEach, expect, test, vi } from "vitest";
import { manualSearchOptions } from "../src/files/manual-search";
import {
  cancelFileSearch,
  restoreFileSearch,
  resumeUnavailableFileSearch,
  submitFileSearch,
  type FileSearchState,
} from "../src/files/file-search-state";
import { ReadController, type ReadHandle } from "../src/lib/read-controller";
import { BrowserConnection } from "../src/lib/browser-connection";
import { deferred, FakeSocket } from "./connection-transport";

afterEach(() => vi.unstubAllGlobals());

async function withSearchServer(
  receive: (response: ServerResponse, requestNumber: number, request: RpcRequest) => void,
  run: (incoming: Promise<void>, requests: () => number) => Promise<void>,
): Promise<void> {
  let requests = 0;
  const incoming = deferred<void>();

  await serveRpc(
    (request, response) => {
      requests++;
      receive(response, requests, request);
      incoming.resolve();
    },
    () => run(incoming.promise, () => requests),
  );
}

interface CurrentSearchFixture {
  state(): FileSearchState;
  readonly handle: ReadHandle;
  start(): void;
  settle(): Promise<void>;
  offline(): void;
  online(): void;
  hide(): void;
  show(): void;
  recover(): void;
  recoverWhileUnmounted(): void;
  cancel(): void;
  replace(): void;
  remount(): void;
}

function currentSearch(): CurrentSearchFixture {
  let state: FileSearchState = submitFileSearch({
    input: { mode: "name", query: "current", includeIgnored: false, wholeWord: false },
  });

  let unavailable = false;
  let active = true;
  let generation = 1;
  let recover = (): void => {};

  const controller = new ReadController({
    visible: () => true,
    subscribe(recovered) {
      recover = recovered;

      return () => {};
    },
    confirmConnection: async () => true,
  });

  let handle: ReadHandle;

  const options = () =>
    manualSearchOptions({
      deviceId: "device",
      workspaceId: "workspace",
      state,
      enabled: active && !unavailable,
      current: () => state,
      connectionGeneration: () => generation,
      unavailable: () => unavailable,
      reading: () => handle.snapshot().busy,
      receive(next) {
        state = next;
      },
    });

  handle = controller.register({ ...options(), enabled: false });

  return {
    state: () => state,
    get handle() {
      return handle;
    },
    start: () => handle.update(options()),
    settle: () => {
      handle.update(options());

      return handle.idle();
    },
    offline() {
      unavailable = true;
      handle.update(options());
    },
    online() {
      unavailable = false;
      state = resumeUnavailableFileSearch(state);
      handle.update(options());
    },
    hide() {
      active = false;
      handle.update(options());
    },
    show() {
      active = true;
      handle.update(options());
    },
    recover() {
      generation++;
      recover();
      handle.update(options());
    },
    recoverWhileUnmounted() {
      handle.detach();
      generation++;
      recover();
    },
    cancel() {
      handle.stop();
      state = cancelFileSearch(state);
      handle.update(options());
    },
    replace() {
      handle.stop();
      state = submitFileSearch({ ...state, input: { ...state.input, query: "replacement" } });
      handle.update(options());
    },
    remount() {
      handle.detach();
      state = restoreFileSearch(state, { generation, deviceAvailable: !unavailable });
      handle = controller.register({ ...options(), enabled: false });
      handle.update(options());
    },
  };
}

function succeedSearch(response: ServerResponse, request: RpcRequest, path = "current.txt"): void {
  succeed(response, request, { matches: [{ path }], truncated: false });
}

test("returning after an events reconnect reruns a search that failed while disconnected once", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const sockets: FakeSocket[] = [];

  const connection = new BrowserConnection({
    devices: async () => ({ devices: [] }),
    socket: () => {
      const socket = new FakeSocket();

      sockets.push(socket);

      return socket.transport;
    },
    visible: () => false,
    compatible: () => true,
    message: () => {},
    opened: () => {},
  });

  let handle: ReadHandle | undefined;

  connection.start();
  try {
    await Promise.resolve();
    sockets[0]!.open();
    sockets[0]!.closed();

    let state = submitFileSearch({
      input: { mode: "name", query: "current", includeIgnored: false, wholeWord: false },
    });

    const controller = new ReadController({
      visible: () => true,
      subscribe: () => () => {},
      confirmConnection: async () => false,
    });

    const options = () =>
      manualSearchOptions({
        deviceId: "device",
        workspaceId: "workspace",
        state,
        enabled: true,
        current: () => state,
        connectionGeneration: () => connection.snapshot().connectionGeneration,
        unavailable: () => false,
        reading: () => handle?.snapshot().busy === true,
        receive: (next) => {
          state = next;
        },
      });

    await withSearchServer(
      (response, requestNumber, request) => {
        if (requestNumber === 1) {
          response.statusCode = 503;
          response.end("Events and HTTP unavailable");
        } else {
          succeedSearch(response, request);
        }
      },
      async (_incoming, requests) => {
        handle = controller.register(options());
        await handle.idle();
        expect(state.submission?.status).toBe("connection-error");
        expect(requests()).toBe(1);
        handle.detach();
        await vi.advanceTimersByTimeAsync(1500);
        sockets[1]!.open();

        state = restoreFileSearch(state, {
          generation: connection.snapshot().connectionGeneration,
          deviceAvailable: true,
        });

        expect(state.submission?.status).toBe("pending");
        handle = controller.register(options());
        await handle.idle();
        expect(state.submission?.status).toBe("succeeded");
        expect(requests()).toBe(2);
      },
    );
  } finally {
    handle?.detach();
    connection.dispose();
    vi.useRealTimers();
  }
});

test.each(["offline", "version_mismatch"])(
  "an in-flight %s event before its failed receipt still retries only the current submission",
  async (code) => {
    let first: ServerResponse | undefined;

    await withSearchServer(
      (response, requestNumber, request) => {
        if (requestNumber === 1) {
          first = response;
        } else {
          succeedSearch(response, request);
        }
      },
      async (incoming, requests) => {
        const search = currentSearch();

        try {
          search.start();
          await incoming;
          search.offline();

          first
            ?.writeHead(200)
            .end(
              JSON.stringify({ id: "reply", outcome: "unknown", error: { code, message: code } }),
            );

          await search.handle.idle();
          search.online();
          await search.handle.idle();
          expect(requests()).toBe(2);
          expect(search.state().result?.matches[0]?.path).toBe("current.txt");
        } finally {
          search.handle.detach();
        }
      },
    );
  },
);

test("success survives remount and device recovery, while a server recovery while unmounted schedules one new search", async () => {
  await withSearchServer(
    (response, _requestNumber, request) => succeedSearch(response, request),
    async (_incoming, requests) => {
      const search = currentSearch();

      try {
        search.start();
        await search.handle.idle();
        await search.settle();
        search.hide();
        search.show();
        search.remount();
        search.offline();
        search.online();
        await search.handle.idle();
        expect(requests()).toBe(1);
        search.recoverWhileUnmounted();
        expect(requests()).toBe(1);
        search.remount();
        await search.handle.idle();
        expect(requests()).toBe(2);
      } finally {
        search.handle.detach();
      }
    },
  );
});

test("a hidden panel records server recovery and waits until it is shown", async () => {
  await withSearchServer(
    (response, _requestNumber, request) => succeedSearch(response, request),
    async (_incoming, requests) => {
      const search = currentSearch();

      try {
        search.start();
        await search.handle.idle();
        await search.settle();
        search.hide();
        search.recover();
        expect(requests()).toBe(1);
        search.show();
        await search.handle.idle();
        expect(requests()).toBe(2);
      } finally {
        search.handle.detach();
      }
    },
  );
});

test("server errors and cancelled current submissions do not retry when the device returns", async () => {
  await withSearchServer(
    (response) =>
      response.writeHead(429).end(JSON.stringify({ error: { code: "busy", message: "busy" } })),
    async (_incoming, requests) => {
      const search = currentSearch();

      try {
        search.start();
        await search.handle.idle();
        await search.settle();
        expect(search.handle.snapshot().error).toMatchObject({ code: "busy" });
        search.offline();
        search.online();
        await search.handle.idle();
        expect(requests()).toBe(1);
        search.cancel();
        search.offline();
        search.online();
        search.recover();
        await search.handle.idle();
        expect(requests()).toBe(1);
      } finally {
        search.handle.detach();
      }
    },
  );
});

test("an abandoned old submission cannot replace the new submission result", async () => {
  let first: { response: ServerResponse; request: RpcRequest } | undefined;

  await withSearchServer(
    (response, requestNumber, request) => {
      if (requestNumber === 1) {
        first = { response, request };
      } else {
        succeedSearch(response, request, "replacement.txt");
      }
    },
    async (incoming, requests) => {
      const search = currentSearch();

      try {
        search.start();
        await incoming;
        search.replace();
        await search.handle.idle();
        if (first) {
          succeedSearch(first.response, first.request, "abandoned.txt");
        }

        expect(requests()).toBe(2);
        expect(search.state().result?.matches[0]?.path).toBe("replacement.txt");
      } finally {
        search.handle.detach();
      }
    },
  );
});
