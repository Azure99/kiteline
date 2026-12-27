import { afterEach, assert, expect, test, vi } from "vitest";
import { ApiError } from "../src/lib/api";
import { uploadFile } from "../src/files/content";
import {
  uploadSummary,
  Uploads,
  type ComposeUpload,
  type UploadRequest,
  type UploadRow,
} from "../src/files/uploads";
import type { UploadedFile } from "@kiteline/shared/protocol";
import { TabDrafts } from "../src/workspace/tab-drafts";
import { startComposeUpload } from "../src/terminal/compose-files";

vi.mock("../src/files/content", () => ({ uploadFile: vi.fn() }));

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function composeRequest({
  visible,
  names = ["a.png"],
}: {
  visible: boolean;
  names?: string[];
}): UploadRequest & ComposeUpload {
  return {
    deviceId: "device",
    workspaceId: "workspace",
    sessionId: "session",
    label: "device / session",
    files: names.map((name) => new File([name], name)),
    isComposeVisible: () => visible,
    onComplete: vi.fn(),
  };
}

function holdUpload(): {
  resolve(result: UploadedFile): void;
  reject(error: Error): void;
  promise: Promise<UploadedFile>;
} {
  let resolve!: (result: UploadedFile) => void;
  let reject!: (error: Error) => void;

  const promise = new Promise<UploadedFile>((success, failure) => {
    resolve = success;
    reject = failure;
  });

  return { promise, resolve, reject };
}

test("creating an attachment batch waits for the explicit run and publishes its progress", async () => {
  const held = holdUpload();

  vi.mocked(uploadFile).mockReturnValue(held.promise);
  const written = vi.fn();
  const uploads = new Uploads(written);
  const request = composeRequest({ visible: true });
  const id = uploads.add(request, { purpose: "attachment", compose: request });

  expect(uploadFile).not.toHaveBeenCalled();
  expect(uploads.snapshot().activeId).toBeUndefined();
  const running = uploads.run(id);
  const options = vi.mocked(uploadFile).mock.calls[0]![0];

  options.onProgress(2);
  expect(uploads.snapshot().batches[0]?.rows[0]).toMatchObject({ status: "sending", sent: 2 });
  held.resolve({ path: ".kiteline-attachments/a-2.png", size: 5 });
  await running;

  expect(request.onComplete).toHaveBeenCalledExactlyOnceWith([
    { path: ".kiteline-attachments/a-2.png", size: 5 },
  ]);

  expect(written).toHaveBeenCalledOnce();
  expect(uploads.snapshot().batches).toEqual([]);
});

test("an open compose keeps failures inline; a retry inserts only that attempt's successful receipts", async () => {
  vi.mocked(uploadFile)
    .mockResolvedValueOnce({ path: "a.png", size: 5 })
    .mockRejectedValueOnce(new ApiError("io_error", "failed", "failed"))
    .mockResolvedValueOnce({ path: "b-2.png", size: 5 });

  const uploads = new Uploads(vi.fn());
  const request = composeRequest({ visible: true, names: ["a.png", "b.png"] });
  const id = uploads.add(request, { purpose: "attachment", compose: request });

  await uploads.run(id);
  expect(uploads.snapshot().activeId).toBeUndefined();

  expect(uploads.snapshot().batches[0]?.rows.map((row) => row.status)).toEqual([
    "succeeded",
    "failed",
  ]);

  expect(request.onComplete).toHaveBeenNthCalledWith(1, [{ path: "a.png", size: 5 }]);
  await uploads.run(id);
  expect(request.onComplete).toHaveBeenNthCalledWith(2, [{ path: "b-2.png", size: 5 }]);
  expect(uploads.snapshot().batches).toEqual([]);
});

test("closed compose failures queue one dialog at a time; collapse retains a batch and close discards it", async () => {
  vi.mocked(uploadFile).mockRejectedValue(new ApiError("io_error", "failed", "failed"));
  const uploads = new Uploads(vi.fn());
  const request = composeRequest({ visible: false });
  const first = uploads.add(request, { purpose: "attachment", compose: request });
  const second = uploads.add(request, { purpose: "attachment", compose: request });

  await uploads.run(first);
  await uploads.run(second);
  expect(uploads.snapshot().activeId).toBe(first);
  uploads.hide(first);
  expect(uploads.snapshot().activeId).toBe(second);
  expect(uploads.snapshot().batches).toHaveLength(2);
  uploads.close(second);
  expect(uploads.snapshot().activeId).toBeUndefined();
  expect(uploads.snapshot().batches.map((batch) => batch.id)).toEqual([first]);
  uploads.show(first);
  expect(uploads.snapshot().activeId).toBe(first);
});

test.each([
  { purpose: "upload", outcome: "failed" },
  { purpose: "upload", outcome: "unknown" },
  { purpose: "attachment", outcome: "failed" },
  { purpose: "attachment", outcome: "unknown" },
] as const)(
  "$purpose stops on an offline $outcome result until an explicit retry",
  async ({ purpose, outcome }) => {
    const pending = "second.png";
    const first = "first.png";
    const request = composeRequest({ visible: true, names: [first, pending] });
    const written: string[] = [];

    const uploads = new Uploads((_batch, file) => {
      written.push(file.path);
    });

    const source =
      purpose === "attachment" ? { purpose, compose: request } : { purpose, folder: "." };

    const id = uploads.add(request, source);

    vi.mocked(uploadFile)
      .mockRejectedValueOnce(new ApiError("offline", "Device disconnected", outcome))
      .mockImplementation(async ({ file }) => ({ path: file.name, size: file.size }));

    expect(uploadSummary(uploads.snapshot().batches).failed).toBe(0);
    await uploads.run(id);
    expect(uploadFile).toHaveBeenCalledOnce();
    expect(written).toEqual([]);

    expect(uploads.snapshot().batches[0]).toMatchObject({
      busy: false,
      rows: [{ status: outcome }, { status: "failed" }],
    });

    const unknown: number = outcome === "unknown" ? 1 : 0;

    expect(uploadSummary(uploads.snapshot().batches)).toMatchObject({
      pending: 0,
      failed: request.files.length - unknown,
      unknown,
    });

    await uploads.run(id);

    const retried = outcome === "unknown" ? [pending] : [first, pending];

    expect(written).toEqual(retried);
    expect(uploadSummary(uploads.snapshot().batches)).toMatchObject({ failed: 0, unknown });

    if (purpose === "attachment") {
      expect(request.onComplete).toHaveBeenLastCalledWith(
        retried.map((path) => ({ path, size: path.length })),
      );
    }
  },
);

test("skipping the failed transfer leaves the unstarted files available for retry", async (): Promise<void> => {
  const uploaded: string[] = [];

  const request: UploadRequest = composeRequest({
    visible: false,
    names: ["notes.txt", "cover.png", "summary.pdf", "charts.csv"],
  });

  const uploads: Uploads = new Uploads((_batch, result) => {
    uploaded.push(result.path);
  });

  const id: string = uploads.add(request, { purpose: "upload", folder: "." });

  vi.mocked(uploadFile).mockImplementation(async ({ file }) => {
    if (file.name === "cover.png") {
      throw new ApiError("offline", "Device disconnected", "failed");
    }

    return { path: file.name, size: file.size };
  });

  await uploads.run(id);

  const { batch } = uploadSummary(uploads.snapshot().batches);

  const interrupted: UploadRow | undefined = batch?.rows.find(
    (row) => row.file.name === "cover.png",
  );

  assert.isDefined(interrupted);
  uploads.updateRow(id, interrupted.id, { status: "skipped" });
  expect(uploadSummary(uploads.snapshot().batches).failed).toBe(2);

  await uploads.run(id);
  expect(uploaded).toEqual(["notes.txt", "summary.pdf", "charts.csv"]);
  expect(uploadFile).toHaveBeenCalledTimes(request.files.length);
  expect(uploads.snapshot().batches).toEqual([]);
});

test("unknown results cannot be retried", async () => {
  vi.mocked(uploadFile).mockRejectedValue(new ApiError("io_error", "unknown", "unknown"));
  const uploads = new Uploads(vi.fn());
  const request = composeRequest({ visible: true });
  const id = uploads.add(request, { purpose: "attachment", compose: request });

  await uploads.run(id);
  expect(uploads.snapshot().batches[0]?.rows[0]?.status).toBe("unknown");
  await uploads.run(id);
  expect(uploadFile).toHaveBeenCalledOnce();
});

test("cancelling a closed batch keeps successful paths and never queues a failure dialog", async () => {
  const held = holdUpload();

  const cancel = vi.fn(async () => {
    held.reject(new ApiError("cancelled", "cancelled", "failed"));
  });

  vi.mocked(uploadFile)
    .mockResolvedValueOnce({ path: "a.png", size: 5 })
    .mockImplementationOnce((options) => {
      options.onReady(cancel);

      return held.promise;
    });

  const uploads = new Uploads(vi.fn());
  const request = composeRequest({ visible: false, names: ["a.png", "b.png", "c.png"] });
  const id = uploads.add(request, { purpose: "attachment", compose: request });
  const running = uploads.run(id);

  await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(2));
  await uploads.cancel(id);
  await running;
  expect(cancel).toHaveBeenCalledOnce();
  expect(request.onComplete).toHaveBeenCalledExactlyOnceWith([{ path: "a.png", size: 5 }]);
  expect(uploads.snapshot()).toEqual({ batches: [], activeId: undefined });
});

test("file-panel uploads close when all remaining rows are skipped or uploaded", async () => {
  vi.mocked(uploadFile).mockResolvedValue({ path: "a.png", size: 5 });
  const uploads = new Uploads(vi.fn());
  const request = composeRequest({ visible: false, names: ["a.png", "b.png"] });
  const id = uploads.add(request, { purpose: "upload", folder: "." });

  uploads.show(id);
  uploads.updateRow(id, 1, { status: "skipped" });
  await uploads.run(id);
  expect(uploads.snapshot().batches).toEqual([]);
  const skipped = uploads.add(request, { purpose: "upload", folder: "." });

  uploads.updateRow(skipped, 0, { status: "skipped" });
  uploads.updateRow(skipped, 1, { status: "skipped" });
  expect(uploads.snapshot().batches).toEqual([]);
});

test("a pending attachment batch uses the reopened editor's selection and keeps failures inline", async () => {
  const target = { deviceId: "device", workspaceId: "workspace", sessionId: "session" };
  const drafts = new TabDrafts();
  const original = drafts.get(target);

  original.setText("keep this suffix", [16, 16]);
  original.setOpen(true);
  const detach = original.observeView(() => true);
  const firstUpload = holdUpload();
  const secondUpload = holdUpload();

  vi.mocked(uploadFile)
    .mockReturnValueOnce(firstUpload.promise)
    .mockReturnValueOnce(secondUpload.promise);

  const uploads = new Uploads(vi.fn());

  const running = startComposeUpload({
    draft: original,
    uploads,
    workspacePath: "/work",
    files: [new File(["first"], "first.png"), new File(["second"], "second.png")],
    label: "device / session",
  });

  detach();
  original.setOpen(false);
  const reopened = drafts.get(target);

  reopened.setOpen(true);
  reopened.observeView(() => true);
  reopened.selection = [0, 4];
  firstUpload.resolve({ path: "first-2.png", size: 5 });
  await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(2));
  secondUpload.reject(new ApiError("io_error", "failed", "failed"));
  await running;

  expect(reopened.snapshot().text).toBe("keep /work/first-2.png this suffix");
  expect(reopened.selection).toEqual([23, 23]);
  expect(uploads.snapshot().activeId).toBeUndefined();
  reopened.setOpen(false);
  expect(uploads.snapshot().activeId).toBeUndefined();

  expect(uploads.snapshot().batches[0]?.rows.map((row) => row.status)).toEqual([
    "succeeded",
    "failed",
  ]);
});

test("retrying three failed attachments counts the active file and both queued files", async () => {
  vi.mocked(uploadFile).mockRejectedValue(new ApiError("io_error", "failed", "failed"));
  const uploads = new Uploads(vi.fn());
  const request = composeRequest({ visible: true, names: ["a.png", "b.png", "c.png"] });
  const id = uploads.add(request, { purpose: "attachment", compose: request });

  await uploads.run(id);
  const firstRetry = holdUpload();

  vi.mocked(uploadFile).mockReturnValueOnce(firstRetry.promise);
  uploads.show(id);
  const retry = uploads.run(id);

  uploads.hide(id);

  expect(uploads.snapshot().batches[0]?.rows.map((row) => row.status)).toEqual([
    "sending",
    "pending",
    "pending",
  ]);

  expect(uploads.attachmentSummary(request).pending).toBe(3);
  expect(uploads.snapshot().activeId).toBeUndefined();

  firstRetry.resolve({ path: "a.png", size: 5 });
  await retry;
});

test("an open but hidden compose auto-prompts when its batch finishes", async () => {
  const draft = new TabDrafts().get({
    deviceId: "device",
    workspaceId: "workspace",
    sessionId: "session",
  });

  draft.setOpen(true);
  let visible = true;
  const detach = draft.observeView(() => visible);
  const held = holdUpload();

  vi.mocked(uploadFile).mockReturnValue(held.promise);
  const uploads = new Uploads(vi.fn());

  const running = startComposeUpload({
    draft,
    uploads,
    workspacePath: "/work",
    files: [new File(["x"], "a.png")],
    label: "Device / Shell",
  });

  visible = false;
  held.reject(new ApiError("io_error", "failed", "failed"));
  await running;
  expect(uploads.snapshot().activeId).toBe(uploads.snapshot().batches[0]?.id);
  expect(uploads.snapshot().batches[0]?.prompt).toBe(true);
  detach();
  expect(draft.isComposeVisible()).toBe(false);
});

test("an attachment retry only prompts again after its dialog is hidden", async () => {
  const uploads = new Uploads(vi.fn());
  const request = composeRequest({ visible: false });
  const id = uploads.add(request, { purpose: "attachment", compose: request });

  vi.mocked(uploadFile).mockRejectedValueOnce(new ApiError("io_error", "failed", "failed"));
  await uploads.run(id);
  expect(uploads.snapshot().activeId).toBe(id);
  expect(uploads.snapshot().batches[0]?.prompt).toBe(true);

  const shownRetry = holdUpload();

  vi.mocked(uploadFile).mockReturnValueOnce(shownRetry.promise);
  const shownRunning = uploads.run(id);

  expect(uploads.snapshot().activeId).toBe(id);
  shownRetry.reject(new ApiError("io_error", "retry failed", "failed"));
  await shownRunning;
  expect(uploads.snapshot().activeId).toBe(id);
  expect(uploads.snapshot().batches[0]?.prompt).toBe(false);

  const hiddenRetry = holdUpload();

  vi.mocked(uploadFile).mockReturnValueOnce(hiddenRetry.promise);
  const hiddenRunning = uploads.run(id);

  uploads.hide(id);
  expect(uploads.snapshot().activeId).toBeUndefined();
  hiddenRetry.reject(new ApiError("io_error", "hidden retry failed", "failed"));
  await hiddenRunning;
  expect(uploads.snapshot().activeId).toBe(id);
  expect(uploads.snapshot().batches[0]?.prompt).toBe(true);
});

test("unmounting a compose view removes its visibility callback before a batch finishes", async () => {
  const draft = new TabDrafts().get({
    deviceId: "device",
    workspaceId: "workspace",
    sessionId: "session",
  });

  draft.setOpen(true);
  const detach = draft.observeView(() => true);
  const held = holdUpload();

  vi.mocked(uploadFile).mockReturnValue(held.promise);
  const uploads = new Uploads(vi.fn());

  const running = startComposeUpload({
    draft,
    uploads,
    workspacePath: "/work",
    files: [new File(["x"], "a.png")],
    label: "Device / Shell",
  });

  detach();
  expect(draft.isComposeVisible()).toBe(false);
  held.reject(new ApiError("io_error", "failed", "failed"));
  await running;
  expect(uploads.snapshot().batches[0]?.prompt).toBe(true);
});

test("a file-panel cancellation retains uploaded rows, marks the interrupted row, and can resume", async () => {
  const held = holdUpload();

  vi.mocked(uploadFile)
    .mockResolvedValueOnce({ path: "a.png", size: 5 })
    .mockImplementationOnce((options) => {
      options.onReady(async () => {
        held.reject(new ApiError("cancelled", "cancelled", "failed"));
      });

      return held.promise;
    })
    .mockResolvedValueOnce({ path: "b.png", size: 5 })
    .mockResolvedValueOnce({ path: "c.png", size: 5 });

  const uploads = new Uploads(vi.fn());
  const request = composeRequest({ visible: false, names: ["a.png", "b.png", "c.png"] });
  const id = uploads.add(request, { purpose: "upload", folder: "." });

  uploads.show(id);
  const running = uploads.run(id);

  await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(2));
  await uploads.cancel(id);
  await running;
  expect(uploads.snapshot().activeId).toBe(id);
  expect(uploads.snapshot().batches[0]).toMatchObject({ busy: false, cancelled: true });
  expect(uploadSummary(uploads.snapshot().batches).failed).toBe(0);

  expect(uploads.snapshot().batches[0]?.rows.map((row) => [row.status, row.error])).toEqual([
    ["succeeded", undefined],
    ["cancelled", undefined],
    ["pending", undefined],
  ]);

  await uploads.run(id);
  expect(uploadFile).toHaveBeenCalledTimes(4);
  expect(uploads.snapshot().batches).toEqual([]);
});

test("attachment summaries keep failure and progress readable and select the earliest failed batch", async () => {
  const uploads = new Uploads(vi.fn());
  const request = composeRequest({ visible: true });

  vi.mocked(uploadFile).mockRejectedValueOnce(new ApiError("io_error", "failed", "failed"));
  const failed = uploads.add(request, { purpose: "attachment", compose: request });

  await uploads.run(failed);
  const held = holdUpload();

  vi.mocked(uploadFile).mockReturnValue(held.promise);

  const pending = uploads.add(
    { ...request, files: [new File(["x"], "b.png"), new File(["y"], "c.png")] },
    { purpose: "attachment", compose: request },
  );

  const running = uploads.run(pending);

  expect(uploads.attachmentSummary(request)).toMatchObject({
    pending: 2,
    failed: 1,
    unknown: 0,
    batch: { id: failed },
  });

  held.resolve({ path: "b.png", size: 1 });
  await running;
});

test("attachment summaries include failed and unconfirmed rows while the same batch is adding", async () => {
  const held = holdUpload();

  vi.mocked(uploadFile)
    .mockRejectedValueOnce(new ApiError("io_error", "failed", "failed"))
    .mockRejectedValueOnce(new ApiError("io_error", "unconfirmed", "unknown"))
    .mockReturnValueOnce(held.promise);

  const uploads = new Uploads(vi.fn());

  const request = composeRequest({
    visible: true,
    names: ["failed.png", "unknown.png", "active.png"],
  });

  const id = uploads.add(request, { purpose: "attachment", compose: request });
  const running = uploads.run(id);

  await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(3));

  expect(uploads.snapshot().batches[0]?.busy).toBe(true);

  expect(uploads.attachmentSummary(request)).toMatchObject({
    failed: 1,
    unknown: 1,
    pending: 1,
    batch: { id },
  });

  held.resolve({ path: "active.png", size: 1 });
  await running;
});

test("attachment summaries combine finished failures with an unconfirmed active batch for one terminal", async () => {
  const held = holdUpload();

  vi.mocked(uploadFile)
    .mockRejectedValueOnce(new ApiError("io_error", "failed", "failed"))
    .mockRejectedValueOnce(new ApiError("io_error", "unconfirmed", "unknown"))
    .mockReturnValueOnce(held.promise);

  const uploads = new Uploads(vi.fn());
  const request = composeRequest({ visible: true, names: ["failed.png"] });
  const firstId = uploads.add(request, { purpose: "attachment", compose: request });

  await uploads.run(firstId);

  const secondId = uploads.add(
    {
      ...request,
      files: [new File(["unknown"], "unknown.png"), new File(["active"], "active.png")],
    },
    { purpose: "attachment", compose: request },
  );

  const running = uploads.run(secondId);

  await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(3));

  expect(uploads.attachmentSummary(request)).toMatchObject({
    failed: 1,
    unknown: 1,
    pending: 1,
    batch: { id: firstId },
  });

  expect(uploads.attachmentSummary({ ...request, sessionId: "another-session" })).toMatchObject({
    failed: 0,
    unknown: 0,
    pending: 0,
    batch: undefined,
  });

  held.resolve({ path: "active.png", size: 1 });
  await running;
});

test("cancellation after sending bytes preserves an unknown write and never resubmits that row", async () => {
  const held = holdUpload();
  const failure = new ApiError("cancelled", "The file write result was not received", "unknown");

  vi.mocked(uploadFile)
    .mockResolvedValueOnce({ path: "a.png", size: 5 })
    .mockImplementationOnce((options) => {
      options.onProgress(options.file.size);

      options.onReady(async () => {
        held.reject(failure);
      });

      return held.promise;
    })
    .mockResolvedValueOnce({ path: "c.png", size: 5 });

  const written = vi.fn();
  const uploads = new Uploads(written);
  const request = composeRequest({ visible: false, names: ["a.png", "b.png", "c.png"] });
  const id = uploads.add(request, { purpose: "upload", folder: "." });

  uploads.show(id);
  const running = uploads.run(id);

  await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(2));
  await uploads.cancel(id);
  await running;

  expect(uploads.snapshot().batches[0]?.rows.map((row) => row.status)).toEqual([
    "succeeded",
    "unknown",
    "pending",
  ]);

  const unknown = uploads.snapshot().batches[0]!.rows[1]!;

  expect(unknown.sent).toBe(unknown.file.size);
  expect(unknown.error).toBe(failure);
  expect(uploads.snapshot().activeId).toBe(id);
  await uploads.run(id);

  expect(vi.mocked(uploadFile).mock.calls.map(([options]) => options.file.name)).toEqual([
    "a.png",
    "b.png",
    "c.png",
  ]);

  expect(uploads.snapshot().batches[0]?.rows.map((row) => row.status)).toEqual([
    "succeeded",
    "unknown",
    "succeeded",
  ]);

  expect(uploads.snapshot().batches[0]?.rows[1]?.error).toBe(failure);

  expect(written.mock.calls.map((call) => call[1])).toEqual([
    { path: "a.png", size: 5 },
    { path: "c.png", size: 5 },
  ]);

  await uploads.run(id);
  expect(uploadFile).toHaveBeenCalledTimes(3);
});
