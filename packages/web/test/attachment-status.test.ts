import { expect, test } from "vitest";
import { createInstance } from "i18next";
import { attachmentResultLabel } from "../src/files/attachment-status";
import { resources } from "../src/i18n";
import type { UploadSummary } from "../src/files/uploads";

interface AttachmentWording {
  name: string;
  summary: UploadSummary;
  en: string | undefined;
  zhCN: string | undefined;
}

const cases: AttachmentWording[] = [
  {
    name: "failed files",
    summary: { failed: 1, unknown: 0, pending: 0 },
    en: "1 file not added",
    zhCN: "1\u00a0个文件未添加",
  },
  {
    name: "unconfirmed files",
    summary: { failed: 0, unknown: 2, pending: 0 },
    en: "2 unconfirmed",
    zhCN: "2\u00a0个结果未确认",
  },
  {
    name: "failed and unconfirmed files",
    summary: { failed: 1, unknown: 2, pending: 0 },
    en: "1 not added, 2 unconfirmed",
    zhCN: "1\u00a0个未添加，2\u00a0个结果未确认",
  },
  {
    name: "failed files with active uploads",
    summary: { failed: 1, unknown: 0, pending: 2 },
    en: "1 file not added, 2 adding",
    zhCN: "1\u00a0个文件未添加，2\u00a0个添加中",
  },
  {
    name: "unconfirmed files with an active upload",
    summary: { failed: 0, unknown: 2, pending: 1 },
    en: "2 unconfirmed, 1 adding",
    zhCN: "2\u00a0个结果未确认，1\u00a0个添加中",
  },
  {
    name: "failed and unconfirmed files with an active upload",
    summary: { failed: 1, unknown: 2, pending: 1 },
    en: "1 not added, 2 unconfirmed, 1 adding",
    zhCN: "1\u00a0个未添加，2\u00a0个结果未确认，1\u00a0个添加中",
  },
  {
    name: "active uploads before any failure",
    summary: { failed: 0, unknown: 0, pending: 2 },
    en: undefined,
    zhCN: undefined,
  },
];

for (const language of ["en", "zh-CN"] as const) {
  test.each(cases)(`attachment results in ${language}: $name`, async (sample) => {
    const instance = createInstance();

    await instance.init({ resources, lng: language, interpolation: { escapeValue: false } });
    const expected = language === "en" ? sample.en : sample.zhCN;

    expect(attachmentResultLabel(instance.t, sample.summary)).toBe(expected);
  });
}
