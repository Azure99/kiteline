import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { formatBytes } from "../src/files/format";
import { UploadDialog, UploadMenu } from "../src/files/upload-dialog";
import { Uploads, type UploadBatch, type UploadRow } from "../src/files/uploads";
import { setLanguagePreference, type Language } from "../src/i18n";
import { ApiError } from "../src/lib/api";

vi.mock("../src/components/ui/dialog", () => {
  const content = ({ children }: { children: ReactNode }): ReactNode => children;

  return {
    Dialog: content,
    DialogContent: content,
    DialogHeader: content,
    DialogTitle: content,
    DialogFooter: content,
  };
});

afterEach(async (): Promise<void> => {
  await setLanguagePreference("auto");
});

type UploadResult = Pick<UploadRow, "file" | "status" | "error">;

function uploadRows(results: UploadResult[]): UploadRow[] {
  return results.map(
    (result: UploadResult, id: number): UploadRow => ({
      ...result,
      id,
      path: result.file.name,
      sent: result.status === "failed" || result.status === "pending" ? 0 : result.file.size,
    }),
  );
}

function renderAttachmentResults({
  prompt,
  cancelled = false,
  results,
}: {
  prompt: boolean;
  cancelled?: boolean;
  results: UploadResult[];
}): string {
  const batch: UploadBatch = {
    id: "attachment-batch",
    deviceId: "device",
    workspaceId: "workspace",
    label: "Shell",
    source: {
      purpose: "attachment",
      compose: { sessionId: "terminal", isComposeVisible: () => true, onComplete() {} },
    },
    rows: uploadRows(results),
    busy: results.some((result: UploadResult): boolean => result.status === "sending"),
    cancelled,
    prompt,
  };

  return renderToStaticMarkup(
    createElement(UploadDialog, { batch, uploads: new Uploads(() => {}), open: true }),
  );
}

function visibleUploadText(markup: string): string {
  return markup
    .replace(/<details\b[^>]*>[\s\S]*?<\/details>/g, "")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function hasButton(markup: string, label: string): boolean {
  const buttons: string[] = markup.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];

  return buttons.some((button: string): boolean => visibleUploadText(button) === label);
}

test.each([
  { prompt: true, alerts: 0 },
  { prompt: false, alerts: 1 },
])("row errors have $alerts alerts when the result prompt is $prompt", ({ prompt, alerts }) => {
  const markup: string = renderAttachmentResults({
    prompt,
    results: [
      {
        file: new File(["image"], "screenshot.png", { type: "image/png" }),
        status: "failed",
        error: new ApiError("permission_denied", "Attachment permission denied"),
      },
    ],
  });

  expect(markup).toContain("Attachment permission denied");
  expect(markup.match(/role="alert"/g) ?? []).toHaveLength(alerts);
});

interface AttachmentFeedback {
  language: Language;
  uploaded: string;
  notUploaded: string;
  adding: string;
  rejected: string;
  denied: string;
  unconfirmed: string;
  timedOut: string;
  notAdded: string;
  retry: string;
}

const feedback: AttachmentFeedback[] = [
  {
    language: "en",
    uploaded: "Uploaded",
    notUploaded: "Not uploaded",
    adding: "1 adding",
    rejected: "Upload rejected",
    denied: "Not added · The device user lacks permission. Check write access to the workspace.",
    unconfirmed:
      "Result unknown. The file may already be in your workspace’s .kiteline-attachments folder. Retry skips this file. Check that folder first. To include the file in your draft, add it again. This will reupload it.",
    timedOut:
      "The operation timed out. Result unknown. The file may already be in your workspace’s .kiteline-attachments folder. This file won’t be resent automatically or on retry. Check that folder first. To include the file in your draft, add it again. This will reupload it.",
    notAdded: "Not added",
    retry: "Retry",
  },
  {
    language: "zh-CN",
    uploaded: "已上传",
    notUploaded: "未上传",
    adding: "1 个添加中",
    rejected: "上传被拒绝",
    denied: "未添加 · 设备用户权限不足，请检查工作区的写入权限。",
    unconfirmed:
      "结果未知，文件可能已保存在工作区的 .kiteline-attachments 目录中。“重试”会跳过此文件。如需加入草稿，请先核对该目录，再重新添加文件（会再次上传）。",
    timedOut:
      "操作已超时。结果未知，文件可能已保存在工作区的 .kiteline-attachments 目录中。此文件不会自动重传，重试时也会跳过。如需加入草稿，请先核对该目录，再重新添加文件（会再次上传）。",
    notAdded: "未添加",
    retry: "重试",
  },
];

test.each(feedback)(
  "mixed attachment results in $language",
  async (wording: AttachmentFeedback): Promise<void> => {
    await setLanguagePreference(wording.language);

    const notes: File = new File(["notes"], "notes.txt");
    const picture: File = new File(["picture"], "picture.png");
    const archive: File = new File(["archive"], "archive.zip");
    const report: File = new File(["report"], "report.pdf");

    const markup: string = renderAttachmentResults({
      prompt: false,
      results: [
        { file: notes, status: "succeeded" },
        {
          file: picture,
          status: "failed",
          error: new ApiError("forbidden", "Origin mismatch"),
        },
        {
          file: archive,
          status: "failed",
          error: new ApiError("permission_denied", "Permission denied"),
        },
        {
          file: report,
          status: "unknown",
          error: new ApiError("io_error", "No operation result was received", "unknown"),
        },
      ],
    });

    const text: string = visibleUploadText(markup);

    expect(text).toContain(`${notes.name} ${formatBytes(notes.size)} ${wording.uploaded}`);

    expect(text).toContain(
      `${picture.name} ${formatBytes(picture.size)} ${wording.rejected} ${archive.name}`,
    );

    expect(text).toContain(`${archive.name} ${formatBytes(archive.size)} ${wording.denied}`);
    expect(text).toContain(`${report.name} ${formatBytes(report.size)} ${wording.unconfirmed}`);
    expect(hasButton(markup, wording.retry)).toBe(true);
    expect(text).not.toContain("Origin mismatch");
    expect(text).not.toContain("No operation result was received");
    expect(markup).not.toMatch(/<details\b[^>]*\bopen\b/);
    expect(markup).toContain("Origin mismatch");
    expect(markup).toContain("No operation result was received");
  },
);

test.each(feedback)(
  "a timeout leaves the attachment unconfirmed without a retry in $language",
  async (wording: AttachmentFeedback): Promise<void> => {
    await setLanguagePreference(wording.language);

    const markup: string = renderAttachmentResults({
      prompt: true,
      results: [
        {
          file: new File(["report"], "report.pdf"),
          status: "unknown",
          error: new ApiError("timeout", "File transfer timed out with no progress", "unknown"),
        },
      ],
    });

    expect(markup).toContain(wording.timedOut);
    expect(markup).not.toContain(wording.notAdded);
    expect(hasButton(markup, wording.retry)).toBe(false);
  },
);

test("a channel timeout before upload and a lost connection after upload have different results", async (): Promise<void> => {
  await setLanguagePreference("en");

  const markup: string = renderAttachmentResults({
    prompt: false,
    results: [
      {
        file: new File(["notes"], "notes.txt"),
        status: "failed",
        error: new ApiError("timeout", "Channel pairing timed out"),
      },
      {
        file: new File(["report"], "report.pdf"),
        status: "unknown",
        error: new ApiError("offline", "Device data connection closed", "unknown"),
      },
    ],
  });

  expect(markup).toContain("Not added · The operation timed out.");
  expect(markup).toContain("The device connection was unavailable. Result unknown.");
});

test("causes without a specific explanation stay in diagnostic details", async (): Promise<void> => {
  await setLanguagePreference("en");

  const markup: string = renderAttachmentResults({
    prompt: false,
    results: [
      {
        file: new File(["notes"], "notes.txt"),
        status: "failed",
        error: new ApiError("io_error", "Failed to fetch"),
      },
      {
        file: new File(["report"], "report.pdf"),
        status: "failed",
        error: new SyntaxError("Invalid JSON"),
      },
    ],
  });

  const text: string = visibleUploadText(markup);

  expect(text.match(/Not added/g)).toHaveLength(2);
  expect(text).not.toContain("Not added ·");
  expect(text).not.toContain("Failed to fetch");
  expect(text).not.toContain("Invalid JSON");
  expect(markup).toContain("Failed to fetch");
  expect(markup).toContain("Invalid JSON");
});

test("a cancellation error while sending does not report the upload as rejected", async (): Promise<void> => {
  await setLanguagePreference("en");

  const markup: string = renderAttachmentResults({
    prompt: false,
    results: [
      {
        file: new File(["report"], "report.pdf"),
        status: "sending",
        error: new ApiError("forbidden", "Origin mismatch"),
      },
    ],
  });

  expect(markup).toContain("This request is not allowed.");
  expect(markup).toContain("Origin mismatch");
  expect(markup).not.toContain("Upload rejected");
  expect(markup).not.toContain("Not added");
});

test.each(feedback)(
  "a cancelled batch can retry only unsent files in $language",
  async (wording: AttachmentFeedback): Promise<void> => {
    await setLanguagePreference(wording.language);

    const markup: string = renderAttachmentResults({
      prompt: false,
      cancelled: true,
      results: [
        {
          file: new File(["report"], "report.pdf"),
          status: "unknown",
          error: new ApiError("cancelled", "Channel cancelled", "unknown"),
        },
        { file: new File(["notes"], "notes.txt"), status: "pending" },
      ],
    });

    const text: string = visibleUploadText(markup);

    expect(text).not.toContain(wording.adding);
    expect(text).toContain(wording.notUploaded);
    expect(text).toContain(wording.unconfirmed);
    expect(hasButton(markup, wording.retry)).toBe(true);
    expect(text).not.toContain("Channel cancelled");
    expect(markup).toContain("Channel cancelled");
  },
);

test("the upload menu counts both failures and missing receipts, but only retries failures", async (): Promise<void> => {
  await setLanguagePreference("en");

  const uploads: Uploads = new Uploads(() => {});

  const blocked: ApiError = new ApiError("busy", "Git had reserved this location", "failed", {
    waitingFor: "git.stage",
  });

  const batch: UploadBatch = {
    id: "reports",
    deviceId: "device",
    workspaceId: "workspace",
    label: "Reports",
    source: { purpose: "upload", folder: "." },
    busy: false,
    cancelled: false,
    prompt: false,
    rows: uploadRows([
      { file: new File(["report"], "report.txt"), status: "succeeded" },
      { file: new File(["notes"], "notes.txt"), status: "failed", error: blocked },
      { file: new File(["cover"], "cover.png"), status: "failed", error: blocked },
      {
        file: new File(["summary"], "summary.pdf"),
        status: "unknown",
        error: new ApiError("offline", "Lost connection", "unknown"),
      },
    ]),
  };

  function menuText(rows: UploadRow[]): string {
    const menu: string = renderToStaticMarkup(
      createElement(UploadMenu, { batches: [{ ...batch, rows }], uploads }),
    );

    return visibleUploadText(menu);
  }

  const markup: string = renderToStaticMarkup(
    createElement(UploadDialog, { batch, uploads, open: true }),
  );

  expect(menuText(batch.rows)).toBe("3 issues");
  expect(menuText(batch.rows.filter((row) => row.status !== "unknown"))).toBe("2 failed");
  expect(menuText(batch.rows.filter((row) => row.status !== "failed"))).toBe("1 unknown");
  expect(hasButton(markup, "Retry failed uploads")).toBe(true);
  expect(visibleUploadText(markup)).toContain("Git had reserved this path for “Stage”.");
  expect(visibleUploadText(markup)).toContain("Check the destination on the device.");
});

test("a missing attachment receipt keeps the Git cause but cannot be retried", async (): Promise<void> => {
  await setLanguagePreference("en");

  const markup: string = renderAttachmentResults({
    prompt: false,
    results: [
      {
        file: new File(["notes"], "notes.txt"),
        status: "unknown",
        error: new ApiError("busy", "Git had reserved this location", "unknown", {
          waitingFor: "git.pull",
        }),
      },
    ],
  });

  const text: string = visibleUploadText(markup);

  expect(text).toContain("Git had reserved this path for “Pull”. Result unknown.");
  expect(text).toContain("Check that folder first.");
  expect(text).not.toContain("Try again once it finishes.");
  expect(hasButton(markup, "Retry")).toBe(false);
});
