import type { Workspace } from "@kiteline/shared/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test } from "vitest";
import { WorktreeWorkspaceAction } from "../src/git/branches-view";
import { setLanguagePreference } from "../src/i18n";

afterEach(async () => {
  await setLanguagePreference("auto");
});

function action(
  rootPath: string,
  {
    worktreePath,
    disabled = false,
    workspaces = [],
  }: { worktreePath?: string; disabled?: boolean; workspaces?: readonly Workspace[] } = {},
): string {
  return renderToStaticMarkup(
    createElement(WorktreeWorkspaceAction, {
      deviceId: "device",
      rootPath,
      worktreePath,
      disabled,
      workspaces,
      onOpenWorkspace: () => {},
    }),
  );
}

test.each(["/projects/main", "C:/projects/主项目"])(
  "only a known worktree different from the selected repository root offers registration: %s",
  async (rootPath) => {
    await setLanguagePreference("en");
    expect(action(rootPath)).toBe("");
    expect(action(rootPath, { worktreePath: rootPath })).toBe("");
    for (const path of [`${rootPath}-feature`, `${rootPath}/nested`]) {
      const markup = action(rootPath, { worktreePath: path });

      expect(markup).toContain("Add as workspace");
      expect(markup).not.toContain('disabled=""');
    }
  },
);

test.each([
  ["en", "Add as workspace"],
  ["zh-CN", "添加为工作区"],
] as const)(
  "registration is unavailable while the repository is inactive (%s)",
  async (language, label) => {
    await setLanguagePreference(language);
    const markup = action("/projects/main", { worktreePath: "/projects/feature", disabled: true });

    expect(markup).toContain(label);
    expect(markup).toContain('disabled=""');
  },
);

test.each([
  ["en", "Open", "Add as workspace"],
  ["zh-CN", "打开", "添加为工作区"],
] as const)(
  "a registered worktree offers opening rather than registration (%s)",
  async (language, open, add) => {
    await setLanguagePreference(language);
    for (const rootPath of ["/projects/main", "C:/projects/主项目"]) {
      const path = `${rootPath}-feature`;
      const registered = { id: "registered", name: "Feature", path };
      const markup = action(rootPath, { worktreePath: path, workspaces: [registered] });

      expect(markup).toContain(open);
      expect(markup).not.toContain(add);
      expect(markup).not.toContain('disabled=""');
      const other = action(rootPath, { worktreePath: `${path}-other`, workspaces: [registered] });

      expect(other).toContain(add);
      expect(other).not.toContain(open);
    }
  },
);
