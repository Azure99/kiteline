import { afterEach, expect, test, vi } from "vitest";
import {
  browserLanguage,
  i18n,
  i18nReady,
  languagePreference,
  resources,
  setLanguagePreference,
} from "../src/i18n";
import { ApiError, errorMessage } from "../src/lib/api";

const unknownResultMessage = {
  en: "Result unknown. The operation may have taken effect.",
  "zh-CN": "结果未知，可能已生效。",
};

afterEach(async () => {
  await setLanguagePreference("auto");
  vi.unstubAllGlobals();
});

test("the first preferred language selects simplified Chinese only for zh tags", () => {
  for (const locale of ["zh", "zh-CN", "zh-TW", "ZH-hant-HK"]) {
    expect(browserLanguage(locale)).toBe("zh-CN");
  }

  for (const locale of ["en", "en-GB", "de", "ja", "zhx", ""]) {
    expect(browserLanguage(locale)).toBe("en");
  }
});

test("manual preference is stored but following the browser is not pinned", async () => {
  await i18nReady;
  const values = new Map<string, string>();

  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });

  vi.stubGlobal("navigator", { languages: ["zh-TW", "en-US"], language: "zh-TW" });
  await setLanguagePreference("en");
  expect(i18n.resolvedLanguage).toBe("en");
  expect([...values.values()]).toEqual(["en"]);
  await setLanguagePreference("auto");
  expect(languagePreference()).toBe("auto");
  expect(i18n.resolvedLanguage).toBe("zh-CN");
  expect(values.size).toBe(0);
  vi.stubGlobal("navigator", { languages: ["fr", "zh"], language: "fr" });
  await setLanguagePreference("auto");
  expect(i18n.resolvedLanguage).toBe("en");
});

test("static resources have nonempty translations and matching interpolation parameters", () => {
  const placeholders = (text: string) =>
    [...text.matchAll(/\{\{(\w+)(?:,[^}]+)?\}\}/g)].map((m) => m[1]).sort();

  for (const group of Object.keys(
    resources.en.translation,
  ) as (keyof typeof resources.en.translation)[]) {
    const source = resources.en.translation[group];
    const translated = resources["zh-CN"].translation[group];

    for (const [key, value] of Object.entries(source)) {
      const translation = translated[key as keyof typeof translated];

      expect(translation, `${group}.${key}`).toBeTruthy();
      if (group === "git" && key === "programsRunningMore") {
        // English names the remaining terminals; Chinese names the total.
        expect(placeholders(value)).toEqual(["extraCount", "names"]);
        expect(placeholders(translation)).toEqual(["count", "names"]);
        continue;
      }

      expect(placeholders(translation)).toEqual(placeholders(value));
    }
  }
});

test("interpolation preserves user text and plural selection uses the active language", async () => {
  await setLanguagePreference("en");
  expect(i18n.t(($) => $.shell.uploadStatus, { count: 1 })).toBe("1 upload");
  expect(i18n.t(($) => $.shell.uploadStatus, { count: 2 })).toBe("2 uploads");
  expect(i18n.t(($) => $.status.reminders, { count: 1 })).toBe("1 terminal with reminders");
  expect(i18n.t(($) => $.status.reminders, { count: 2 })).toBe("2 terminals with reminders");
  expect(i18n.t(($) => $.devices.terminals, { count: 1234 })).toBe("1,234 terminals");
  expect(i18n.t(($) => $.git.commitStagedCount, { count: 1 })).toBe("1 staged file");
  expect(i18n.t(($) => $.git.commitStagedCount, { count: 2 })).toBe("2 staged files");
  const path = "项目/{{count}}/<config>.txt";

  expect(i18n.t(($) => $.shell.downloadFailed, { path, error: "original" })).toContain(path);
  await setLanguagePreference("zh-CN");
  expect(i18n.t(($) => $.shell.uploadStatus, { count: 2 })).toBe("上传状态 2");
  expect(i18n.t(($) => $.status.reminders, { count: 2 })).toBe("2 个终端有提醒");
  expect(i18n.t(($) => $.git.commitStagedCount, { count: 1 })).toBe("已暂存 1 个文件");
  expect(i18n.t(($) => $.git.commitStagedCount, { count: 2 })).toBe("已暂存 2 个文件");
});

test("error summaries distinguish unconfirmed results from failures", async () => {
  const cases = [
    {
      code: "io_error",
      outcome: "unknown",
      message: "No operation result was received",
      en: `${unknownResultMessage.en} [io_error] No operation result was received`,
      "zh-CN": `${unknownResultMessage["zh-CN"]} [io_error] No operation result was received`,
    },
    {
      code: "io_error",
      outcome: "failed",
      message: "Original diagnostic",
      en: "The operation could not be completed. [io_error] Original diagnostic",
      "zh-CN": "操作未能完成。 [io_error] Original diagnostic",
    },
    {
      code: "future_error",
      outcome: "unknown",
      message: "Original diagnostic",
      en: `${unknownResultMessage.en} [future_error] Original diagnostic`,
      "zh-CN": `${unknownResultMessage["zh-CN"]} [future_error] Original diagnostic`,
    },
    {
      code: "future_error",
      outcome: "failed",
      message: "Original diagnostic",
      en: "The operation could not be completed. [future_error] Original diagnostic",
      "zh-CN": "操作未能完成。 [future_error] Original diagnostic",
    },
    {
      code: "offline",
      outcome: "unknown",
      message: "Device connection lost",
      en: `${unknownResultMessage.en} [offline] Device connection lost`,
      "zh-CN": `${unknownResultMessage["zh-CN"]} [offline] Device connection lost`,
    },
  ] as const;

  for (const language of ["en", "zh-CN"] as const) {
    await setLanguagePreference(language);
    for (const example of cases) {
      expect(errorMessage(new ApiError(example.code, example.message, example.outcome))).toBe(
        example[language],
      );
    }

    expect(errorMessage(new Error("Original diagnostic"))).toBe(
      language === "en"
        ? "The operation could not be completed. Original diagnostic"
        : "操作未能完成。 Original diagnostic",
    );
  }
});

test("existing errors are translated at display time without changing diagnostics or metadata", async () => {
  const details = { path: "原路径" };
  const result = { completed: ["one"] };

  const error = new ApiError("conflict", "original diagnostic", "unknown", details, result);
  const commandError = new ApiError("command_failed", "git exited 1", "failed");
  const partialError = new ApiError("command_failed", "checkout rejected", "partial");

  await setLanguagePreference("en");

  expect(errorMessage(error).slice(0, unknownResultMessage.en.length)).toBe(
    unknownResultMessage.en,
  );

  expect(errorMessage(partialError)).toBe(
    "The operation was only partially completed. The command failed. [command_failed] checkout rejected",
  );

  expect(errorMessage(commandError)).toBe("The command failed. [command_failed] git exited 1");
  await setLanguagePreference("zh-CN");

  expect(errorMessage(error).slice(0, unknownResultMessage["zh-CN"].length)).toBe(
    unknownResultMessage["zh-CN"],
  );

  expect(errorMessage(partialError)).toBe(
    "操作部分完成。 命令执行失败。 [command_failed] checkout rejected",
  );

  expect(errorMessage(commandError)).toBe("命令执行失败。 [command_failed] git exited 1");
  expect(errorMessage(error)).toContain("[conflict] original diagnostic");

  expect(error).toMatchObject({
    code: "conflict",
    message: "original diagnostic",
    outcome: "unknown",
    details,
    result,
  });

  expect(
    errorMessage(new ApiError("unauthenticated", "bad password"), { context: "login" }),
  ).toContain("密码不正确");
});

test("notices can omit API diagnostics while retaining the full error for details", async () => {
  await setLanguagePreference("zh-CN");
  const error = new ApiError("conflict", "original diagnostic", "unknown");

  expect(errorMessage(error, { diagnostic: false })).toBe("结果未知，可能已生效。");

  expect(
    errorMessage(new ApiError("conflict", "original diagnostic", "failed"), { diagnostic: false }),
  ).toBe("目标已存在或已被改动。");

  expect(error.message).toBe("original diagnostic");
});

test("recording faults retain their localized explanation without diagnostics", async () => {
  await setLanguagePreference("zh-CN");

  expect(
    errorMessage(new ApiError("recording_unavailable", "recorder exited", "failed"), {
      diagnostic: false,
    }),
  ).toBe("终端记录器不可用。");

  await setLanguagePreference("en");

  expect(
    errorMessage(new ApiError("recording_unavailable", "recorder exited", "failed"), {
      diagnostic: false,
    }),
  ).toBe("Terminal recording is unavailable.");
});
