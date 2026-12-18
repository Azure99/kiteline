import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, expect, test, vi } from "vitest";
import type {
  ChannelParams,
  ChannelReady,
  FileMeta,
  UploadedFile,
} from "@kiteline/shared/protocol";
import { ApiError, api } from "../src/lib/api";
import { readController, type ReadIO } from "../src/lib/read-controller";
import { deviceFilesResource } from "../src/files/read-resource";
import { Uploads, type UploadBatch, type UploadSource } from "../src/files/uploads";

interface UploadExchange {
  method: string;
  path: string;
  file?: File;
  upload: { onprogress?: (event: { loaded: number }) => void };
  deliverResponse(reply: { status: number; body: unknown }): void;
  loseResponse(): void;
}

interface ChannelReservation {
  channelId: string;
  body: unknown;
}

interface DeviceReadExchange {
  deviceId: string;
  workspaceId: string;
  deliverResponse(value: string): void;
}

afterEach(() => vi.unstubAllGlobals());

async function serveUploadTransport(
  run: (transport: {
    events: EventTarget;
    reservations: ChannelReservation[];
    cancellations: string[];
    exchanges: UploadExchange[];
    reads: DeviceReadExchange[];
  }) => Promise<void>,
): Promise<void> {
  const reservations: ChannelReservation[] = [];
  const cancellations: string[] = [];
  const exchanges: UploadExchange[] = [];
  const reads: DeviceReadExchange[] = [];

  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://localhost");
    const path = url.pathname;

    if (request.method === "GET" && path === "/device-read") {
      request.resume();

      reads.push({
        deviceId: url.searchParams.get("deviceId")!,
        workspaceId: url.searchParams.get("workspaceId")!,
        deliverResponse: (value) => {
          if (response.writableEnded || response.destroyed) {
            return;
          }

          response.writeHead(200).end(JSON.stringify({ value }));
        },
      });

      return;
    }

    if (request.method === "DELETE") {
      request.resume();
      cancellations.push(path);
      response.writeHead(200).end(JSON.stringify({ found: true }));

      return;
    }

    if (request.method !== "POST" || path !== "/api/devices/device/channels") {
      request.resume();
      response.writeHead(500).end("Unexpected upload HTTP request");

      return;
    }

    let body = "";

    request.setEncoding("utf8");

    request.on("data", (chunk: string) => {
      body += chunk;
    });

    request.on("end", () => {
      const input = JSON.parse(body) as { kind: "file.write"; params: ChannelParams["file.write"] };

      const targetPath =
        input.params.purpose === "attachment"
          ? `.kiteline-attachments/${input.params.name}`
          : input.params.path;

      const channelId = `upload-${reservations.length + 1}`;

      const ready: ChannelReady<FileMeta> = {
        channelId,
        meta: {
          size: input.params.size,
          contentType: "application/octet-stream",
          filename: targetPath.split("/").at(-1)!,
          targetPath,
        },
      };

      reservations.push({ channelId, body: input });
      response.writeHead(200).end(JSON.stringify(ready));
    });
  });

  const events = new EventTarget();

  vi.stubGlobal("window", events);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();

  if (!address || typeof address === "string") {
    throw new Error("No upload HTTP test address");
  }

  const origin = `http://127.0.0.1:${address.port}`;
  const nativeFetch = globalThis.fetch;

  vi.stubGlobal("fetch", (path: RequestInfo | URL, options?: RequestInit) =>
    nativeFetch(new URL(String(path), origin), options),
  );

  // Node has no XHR; channel requests use HTTP and PUT events are controlled at the XHR API.
  vi.stubGlobal(
    "XMLHttpRequest",
    class implements UploadExchange {
      method = "";
      path = "";
      file?: File;
      status = 0;
      response: unknown;
      upload: UploadExchange["upload"] = {};
      onload!: () => void;
      onerror!: () => void;

      open(method: string, path: string): void {
        this.method = method;
        this.path = path;
      }

      getResponseHeader(): null {
        return null;
      }

      send(file: File): void {
        this.file = file;
        exchanges.push(this);
      }

      deliverResponse({ status, body }: { status: number; body: unknown }): void {
        this.status = status;
        this.response = body;
        this.onload();
      }

      loseResponse(): void {
        this.onerror();
      }
    },
  );

  try {
    await run({ events, reservations, cancellations, exchanges, reads });
  } finally {
    server.closeAllConnections();

    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

test.each(["upload", "attachment"] as const)(
  "a %s batch permits new device reads during upload and rereads them after its receipts",
  async (purpose) => {
    await serveUploadTransport(async ({ reservations, exchanges, reads }) => {
      const received: string[] = [];
      let initialContext: ReadIO | undefined;

      const readDevice = async (
        deviceId: string,
        workspaceId: string,
        signal: AbortSignal,
      ): Promise<string> => {
        const query = new URLSearchParams({ deviceId, workspaceId });
        const result = await api<{ value: string }>(`/device-read?${query}`, { signal });

        return result.value;
      };

      const reader = readController.register({
        enabled: true,
        resource: deviceFilesResource("device"),
        read(io) {
          initialContext ??= io;

          return readDevice("device", "workspace", io.signal);
        },
        receive(value) {
          received.push(value);
        },
      });

      const replacement = readController.register({
        enabled: false,
        resource: deviceFilesResource("device"),
        read: ({ signal }) => readDevice("device", "another-workspace", signal),
      });

      const otherDevice = readController.register({
        enabled: false,
        resource: deviceFilesResource("other-device"),
        read: ({ signal }) => readDevice("other-device", "workspace", signal),
      });

      const written = vi.fn<(batch: UploadBatch, result: UploadedFile) => void>();
      const completed = vi.fn();
      const uploads = new Uploads(written);
      const files = [new File(["first"], "a.png"), new File(["second"], "b.png")];

      const request = {
        deviceId: "device",
        workspaceId: "workspace",
        files,
        label: "Device / Workspace",
      };

      const source: UploadSource =
        purpose === "attachment"
          ? {
              purpose,
              compose: {
                sessionId: "session",
                isComposeVisible: () => true,
                onComplete: completed,
              },
            }
          : { purpose, folder: "uploads" };

      const id = uploads.add(request, source);

      await vi.waitFor(() => expect(reads).toHaveLength(1));
      const initialRead = reads[0]!;

      expect(reservations).toEqual([]);
      expect(exchanges).toEqual([]);
      const running = uploads.run(id);

      try {
        expect(initialContext?.signal.aborted).toBe(true);

        replacement.update({
          enabled: true,
          resource: deviceFilesResource("device"),
          read: ({ signal }) => readDevice("device", "another-workspace", signal),
        });

        otherDevice.update({
          enabled: true,
          resource: deviceFilesResource("other-device"),
          read: ({ signal }) => readDevice("other-device", "workspace", signal),
        });

        await vi.waitFor(() => expect(reads).toHaveLength(3));

        expect(
          reads.slice(1).map(({ deviceId, workspaceId }) => ({ deviceId, workspaceId })),
        ).toEqual(
          expect.arrayContaining([
            { deviceId: "device", workspaceId: "another-workspace" },
            { deviceId: "other-device", workspaceId: "workspace" },
          ]),
        );

        for (const reading of reads.slice(1)) {
          reading.deliverResponse("current");
        }

        await Promise.all([replacement.idle(), otherDevice.idle()]);
        const readsBeforeRefresh = reads.length;
        const refreshed = reader.refresh();

        await vi.waitFor(() => expect(reads).toHaveLength(readsBeforeRefresh + 1));
        const refreshRead = reads.at(-1)!;

        refreshRead.deliverResponse("current");
        await refreshed;
        expect(received).toEqual(["current"]);
        const readsBeforeReceipts = reads.length;

        await vi.waitFor(() => expect(exchanges).toHaveLength(1));
        const first = exchanges[0]!;

        expect(first.method).toBe("PUT");

        expect(new URL(first.path, "http://localhost").pathname).toBe(
          `/api/channels/${reservations[0]!.channelId}/content`,
        );

        expect(first.file).toBe(files[0]);

        expect(reservations[0]!.body).toMatchObject({
          kind: "file.write",
          params:
            purpose === "attachment"
              ? { purpose, workspaceId: "workspace", name: "a.png", size: files[0]!.size }
              : {
                  purpose,
                  workspaceId: "workspace",
                  path: "uploads/a.png",
                  size: files[0]!.size,
                  createOnly: true,
                },
        });

        const results: UploadedFile[] = files.map((file) => ({
          path: `${purpose === "attachment" ? ".kiteline-attachments" : "uploads"}/${file.name}`,
          size: file.size,
        }));

        first.deliverResponse({ status: 200, body: { outcome: "succeeded", result: results[0] } });
        await vi.waitFor(() => expect(exchanges).toHaveLength(2));
        expect(written).toHaveBeenCalledTimes(1);
        expect(completed).not.toHaveBeenCalled();
        expect(reads).toHaveLength(readsBeforeReceipts);
        expect(exchanges[1]!.file).toBe(files[1]);

        exchanges[1]!.deliverResponse({
          status: 200,
          body: { outcome: "succeeded", result: results[1] },
        });

        const sameDeviceWorkspaces = ["workspace", "another-workspace"];

        await vi.waitFor(() =>
          expect(reads).toHaveLength(readsBeforeReceipts + sameDeviceWorkspaces.length),
        );

        const completionReads = reads.slice(readsBeforeReceipts);

        expect(completionReads.every(({ deviceId }) => deviceId === "device")).toBe(true);

        expect(completionReads.map(({ workspaceId }) => workspaceId).sort()).toEqual(
          sameDeviceWorkspaces.sort(),
        );

        for (const reading of completionReads) {
          reading.deliverResponse("after upload");
        }

        await running;
        await Promise.all([reader.idle(), replacement.idle()]);
        expect(written.mock.calls.map(([, result]) => result)).toEqual(results);
        if (purpose === "attachment") {
          expect(completed).toHaveBeenCalledExactlyOnceWith(results);
        } else {
          expect(completed).not.toHaveBeenCalled();
        }

        expect(uploads.snapshot().batches).toEqual([]);
        expect(received).toEqual(["current", "after upload"]);
        expect(reads.filter(({ deviceId }) => deviceId === "other-device")).toHaveLength(1);
        initialRead.deliverResponse("obsolete");
        await reader.idle();
        expect(received).toEqual(["current", "after upload"]);
      } finally {
        for (const reading of reads) {
          reading.deliverResponse("cleanup");
        }

        reader.detach();
        replacement.detach();
        otherDevice.detach();
        uploads.dispose();
        for (const exchange of exchanges) {
          exchange.loseResponse();
        }

        await running;
      }
    });
  },
);

test("an attachment cancellation after XHR send retains a lost receipt without resending its file", async () => {
  await serveUploadTransport(async ({ reservations, cancellations, exchanges }) => {
    const written = vi.fn();
    const completed = vi.fn();
    const uploads = new Uploads(written);

    const files = [
      new File(["first"], "a.png"),
      new File(["second"], "b.png"),
      new File(["third"], "c.png"),
    ];

    const id = uploads.add(
      {
        deviceId: "device",
        workspaceId: "workspace",
        files,
        label: "Device / Session",
      },
      {
        purpose: "attachment",
        compose: {
          sessionId: "session",
          isComposeVisible: () => false,
          onComplete: completed,
        },
      },
    );

    uploads.show(id);
    let running = uploads.run(id);

    try {
      await vi.waitFor(() => expect(exchanges).toHaveLength(1));
      const firstResult = { path: ".kiteline-attachments/a.png", size: files[0]!.size };

      exchanges[0]!.deliverResponse({
        status: 200,
        body: { outcome: "succeeded", result: firstResult },
      });

      await vi.waitFor(() => expect(exchanges).toHaveLength(2));
      const interrupted = exchanges[1]!;

      expect(interrupted.method).toBe("PUT");
      expect(interrupted.file).toBe(files[1]);
      expect(await interrupted.file!.text()).toBe("second");
      const interruptedPath = `/api/channels/${reservations[1]!.channelId}`;

      expect(new URL(interrupted.path, "http://localhost").pathname).toBe(
        `${interruptedPath}/content`,
      );

      interrupted.upload.onprogress!({ loaded: files[1]!.size });

      expect(uploads.snapshot().batches[0]?.rows[1]).toMatchObject({
        status: "sending",
        sent: files[1]!.size,
      });

      await uploads.cancel(id);
      expect(cancellations).toContain(interruptedPath);
      expect(uploads.snapshot().batches[0]).toMatchObject({ busy: true, cancelled: true });
      interrupted.loseResponse();
      await running;

      expect(uploads.snapshot().batches[0]?.rows.map((row) => row.status)).toEqual([
        "succeeded",
        "unknown",
        "pending",
      ]);

      const unknown = uploads.snapshot().batches[0]!.rows[1]!;
      const failure = unknown.error;

      expect(unknown.sent).toBe(unknown.file.size);
      expect(failure).toBeInstanceOf(ApiError);
      expect(failure).toMatchObject({ code: "io_error", outcome: "unknown" });

      expect(uploads.snapshot().batches[0]).toMatchObject({
        busy: false,
        cancelled: true,
        prompt: false,
      });

      expect(uploads.snapshot().activeId).toBeUndefined();
      expect(completed).toHaveBeenNthCalledWith(1, [firstResult]);
      expect(exchanges.map((exchange) => exchange.file?.name)).toEqual(["a.png", "b.png"]);

      uploads.show(id);
      expect(uploads.snapshot().activeId).toBe(id);
      running = uploads.run(id);
      await vi.waitFor(() => expect(exchanges).toHaveLength(3));
      expect(exchanges.map((exchange) => exchange.file?.name)).toEqual(["a.png", "b.png", "c.png"]);
      const lastResult = { path: ".kiteline-attachments/c.png", size: files[2]!.size };

      exchanges[2]!.deliverResponse({
        status: 200,
        body: { outcome: "succeeded", result: lastResult },
      });

      await running;

      expect(uploads.snapshot().batches[0]?.rows.map((row) => row.status)).toEqual([
        "succeeded",
        "unknown",
        "succeeded",
      ]);

      expect(uploads.snapshot().batches[0]?.rows[1]?.error).toBe(failure);
      expect(written.mock.calls.map(([, result]) => result)).toEqual([firstResult, lastResult]);
      expect(completed).toHaveBeenNthCalledWith(2, [lastResult]);
      await uploads.run(id);
      expect(exchanges).toHaveLength(3);
      expect(reservations).toHaveLength(3);
    } finally {
      uploads.dispose();
      for (const exchange of exchanges) {
        exchange.loseResponse();
      }

      await running;
    }
  });
});
