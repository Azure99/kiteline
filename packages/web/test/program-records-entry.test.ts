import { expect, test } from "vitest";
import { ProgramRecordsEntry, type RecordsReading } from "../src/devices/workspace-badge";

test("a detail can only inherit the accepted body actually rendered in its list row", () => {
  const accepted: RecordsReading = {
    records: [{ id: "program", state: "working", msg: "Accepted" }],
  };

  const entry = new ProgramRecordsEntry(accepted);

  expect(entry.currentEntry({ valid: true, busy: false }, accepted)).toBe(accepted);
  expect(entry.currentEntry({ valid: false, busy: false }, accepted)).toBeUndefined();

  const pendingRender: RecordsReading = {
    records: [{ id: "program", state: "done", msg: "Finished" }],
  };

  const options = entry.readOptions({
    terminal: {
      deviceId: "device",
      workspaceId: "workspace",
      sessionId: "session",
      name: "Shell",
      current: true,
    },
    revision: "same",
    receive() {},
  });

  options.receive?.(pendingRender);
  expect(entry.currentEntry({ valid: true, busy: false }, accepted)).toBeUndefined();
  expect(entry.currentEntry({ valid: true, busy: false }, pendingRender)).toBe(pendingRender);
});
