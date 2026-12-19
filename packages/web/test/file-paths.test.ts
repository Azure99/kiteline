import { expect, test } from "vitest";
import { uploadTargetLabel } from "../src/files/format";
import { deviceAbsolutePath } from "../src/files/paths";

test.each([
  ["/workspace/project", "files/说明's file.txt", "/workspace/project/files/说明's file.txt"],
  ["/", "files/name.txt", "/files/name.txt"],
  ["C:\\project", "files/说明's file.txt", "C:\\project\\files\\说明's file.txt"],
  ["C:\\", "name.txt", "C:\\name.txt"],
  ["\\\\server\\share", "files/name.txt", "\\\\server\\share\\files\\name.txt"],
  ["\\\\server\\share\\project\\", "files/name.txt", "\\\\server\\share\\project\\files\\name.txt"],
] as const)(
  "device path from %s preserves the final relative file path",
  (root, relative, expected) => {
    expect(deviceAbsolutePath(root, relative)).toBe(expected);
  },
);

test.each([
  { targetName: "Shell", path: "/work", label: "Device · Shell · /work" },
  { targetName: "Shell", path: "C:\\work", label: "Device · Shell · C:\\work" },
  { targetName: "Project", path: ".", label: "Device · Project" },
  { targetName: "Project", path: "docs/images", label: "Device · Project · docs/images" },
])("upload destination for $targetName in $path", ({ targetName, path, label }) => {
  expect(uploadTargetLabel({ deviceName: "Device", targetName, path })).toBe(label);
});
