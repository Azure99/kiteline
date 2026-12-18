import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import type { GitComparison } from "@kiteline/shared/protocol";
import type { ReadOptions } from "../src/lib/read-controller";
import { CompareView } from "../src/git/compare-view";
import { setLanguagePreference } from "../src/i18n";

const reading = vi.hoisted(() => {
  const value: { busy: boolean; comparison?: GitComparison } = { busy: true };

  return value;
});

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();

  return {
    ...react,
    useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  };
});

vi.mock("../src/devices/use-device-connection-status", () => ({
  useDeviceDisplayStates: () => () => ({ status: "online", text: "online" }),
}));

vi.mock("../src/git/use-repos", () => ({
  useRepoRead: (
    _repoId: string,
    _discovery: unknown,
    options: ReadOptions<{ comparison: GitComparison; pages: number }>,
  ) => {
    if (reading.comparison) {
      options.receive?.({ comparison: reading.comparison, pages: 1 });
    }

    return { busy: reading.busy };
  },
}));

afterEach(async () => {
  reading.comparison = undefined;
  await setLanguagePreference("auto");
});

function renderComparison(): string {
  return renderToStaticMarkup(
    createElement(CompareView, {
      deviceId: "device",
      workspaceId: "workspace",
      repoId: "repository",
      active: true,
      visible: true,
      discovery: {
        found: () => true,
        register: () => {
          throw new Error("Mocked read registration");
        },
        update() {},
        forget() {},
        status: () => {
          throw new Error("Mocked status reading");
        },
      },
      resource: {},
      selection: {},
      onTarget() {},
    }),
  );
}

test("a first comparison read shows reading while no result is available", async () => {
  await setLanguagePreference("en");
  expect(renderComparison()).toContain("Reading");
});

test.each([
  { files: [], expected: "No file changes" },
  { files: [{ status: "M", path: "application.ts" }], expected: "application.ts" },
] satisfies { files: GitComparison["files"]; expected: string }[])(
  "any refresh with an existing comparison keeps its result ($expected)",
  async ({ files, expected }) => {
    await setLanguagePreference("en");

    reading.comparison = {
      baseRef: "refs/remotes/origin/main",
      mergeBaseOid: "a".repeat(40),
      bases: [{ ref: "refs/remotes/origin/main", name: "origin/main" }],
      files,
      listToken: "comparison-list",
    };

    const markup = renderComparison();

    expect(markup).toContain(expected);
    expect(markup).not.toContain("Reading");
  },
);
