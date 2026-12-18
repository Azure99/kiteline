import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { UploadDialog } from "../src/files/upload-dialog";
import { Uploads, type UploadBatch } from "../src/files/uploads";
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

test.each([
  { prompt: true, alerts: 0 },
  { prompt: false, alerts: 1 },
])("row errors have $alerts alerts when the result prompt is $prompt", ({ prompt, alerts }) => {
  const file = new File(["image"], "screenshot.png", { type: "image/png" });

  const batch: UploadBatch = {
    id: "attachment-batch",
    deviceId: "device",
    workspaceId: "workspace",
    files: [file],
    label: "screenshot.png",
    source: {
      purpose: "attachment",
      compose: { sessionId: "terminal", isComposeVisible: () => true, onComplete() {} },
    },
    rows: [
      {
        id: 0,
        file,
        path: "screenshot.png",
        sent: 0,
        status: "failed",
        error: new ApiError("permission_denied", "Attachment permission denied"),
      },
    ],
    busy: false,
    cancelled: false,
    prompt,
  };

  const markup = renderToStaticMarkup(
    createElement(UploadDialog, { batch, uploads: new Uploads(() => {}), open: true }),
  );

  expect(markup).toContain("Attachment permission denied");
  expect(markup.match(/role="alert"/g) ?? []).toHaveLength(alerts);
});
