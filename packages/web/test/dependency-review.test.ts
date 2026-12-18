import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";

type DependencyCheckpoint = {
  manifest: string;
  dependency: string;
  version: string;
  checkpoint: string;
};

const checkpoints: DependencyCheckpoint[] = [
  {
    manifest: "packages/agent/package.json",
    dependency: "chokidar",
    version: "6.0.0",
    checkpoint: "packages/agent/patches/chokidar@6.0.0.patch",
  },
  {
    manifest: "packages/web/package.json",
    dependency: "@base-ui/react",
    version: "1.8.0",
    checkpoint: "packages/web/src/components/ui/README.md",
  },
  {
    manifest: "packages/web/package.json",
    dependency: "react-resizable-panels",
    version: "4.12.4",
    checkpoint: "packages/web/src/styles.css",
  },
  {
    manifest: "packages/server/package.json",
    dependency: "ws",
    version: "8.21.0",
    checkpoint: "packages/server/src/channels.ts",
  },
];

test.each(checkpoints)(
  "$manifest: review $dependency assumptions when upgrading",
  ({ manifest, dependency, version, checkpoint }: DependencyCheckpoint): void => {
    const packageJson: { dependencies: Record<string, string> } = JSON.parse(
      readFileSync(resolve(manifest), "utf8"),
    );

    expect(
      packageJson.dependencies[dependency],
      `Review ${checkpoint}, then update the checked version`,
    ).toBe(version);
  },
);
