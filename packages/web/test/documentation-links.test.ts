import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { recoveryGuide } from "../src/lib/auth-request";
import { cliGuide, cliTargets } from "../src/cli/commands";
import { viteGuide } from "../src/devices/port-dialog";
import { uninstallGuide } from "../src/devices/uninstall-instructions";
import GithubSlugger from "github-slugger";
import { expect, test } from "vitest";

function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);

    return entry.isDirectory() ? files(path) : [path];
  });
}

function headings(path: string): string[] {
  const slugger = new GithubSlugger();
  const source = readFileSync(path, "utf8").replace(/^```[^\n]*\n[\s\S]*?^```/gm, "");

  return [...source.matchAll(/^#{1,6} (.+)$/gm)].map((match) => slugger.slug(match[1]!));
}

test("web guide links resolve to existing headings", () => {
  for (const language of ["zh-CN", "en"]) {
    const links = [
      recoveryGuide("test", language),
      uninstallGuide(language),
      viteGuide(language),
      ...cliTargets.map((target) => cliGuide("test", target, language)),
    ];

    for (const link of links) {
      const url = new URL(link);
      const file = url.pathname.split("/docs/guide/")[1]!;

      expect(headings(resolve("docs/guide", file)), link).toContain(
        decodeURIComponent(url.hash.slice(1)),
      );
    }
  }
});

test("Chinese and English guides have the same number of headings", () => {
  for (const file of files(resolve("docs/guide"))) {
    if (!file.endsWith(".md") || file.endsWith(".en.md")) {
      continue;
    }

    expect(headings(file.replace(/\.md$/, ".en.md")).length, file).toBe(headings(file).length);
  }
});
