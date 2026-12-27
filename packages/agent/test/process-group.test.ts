import { afterEach, expect, test, vi } from "vitest";
import { stopGroup, waitForGroup } from "../src/process-group.js";

const readProcessTable = vi.hoisted(() =>
  vi.fn<() => Promise<{ stdout: string; stderr: string }>>(),
);

vi.mock("node:child_process", async () => {
  const { promisify } = await import("node:util");

  return { execFile: Object.assign(vi.fn(), { [promisify.custom]: readProcessTable }) };
});

const platform = process.platform;
const group = 4321;
const refused = Object.assign(new Error("kill EPERM"), { code: "EPERM" });
const gone = Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });

afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform });
  vi.restoreAllMocks();
  readProcessTable.mockReset();
});

test("macOS waits for the last live member after refusing the group signals", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });

  const signals = vi.spyOn(process, "kill").mockImplementation(() => {
    throw refused;
  });

  const onError = vi.fn();

  readProcessTable
    .mockResolvedValueOnce({ stdout: `${group} Z\n${group} S+\n`, stderr: "" })
    .mockResolvedValue({ stdout: `1 ?E\n${group} Z+\n`, stderr: "" });

  await stopGroup(group, (check) => waitForGroup(group, onError, check), 0, onError);

  expect(signals).toHaveBeenCalledWith(-group, "SIGKILL");
  expect(readProcessTable).toHaveBeenCalledTimes(2);
  expect(onError).not.toHaveBeenCalled();
});

test.each([
  { stdout: "", stderr: "" },
  { stdout: `${group} Z\n${group}`, stderr: "" },
  { stdout: `${group} Z\n${group}\n`, stderr: "" },
  { stdout: `${group} Z\n`, stderr: "ps: failed" },
])("macOS retries an incomplete process table: %o", async (incomplete) => {
  Object.defineProperty(process, "platform", { value: "darwin" });

  vi.spyOn(process, "kill").mockImplementation(() => {
    throw refused;
  });

  const onError = vi.fn();

  readProcessTable
    .mockResolvedValueOnce(incomplete)
    .mockResolvedValue({ stdout: `${group} Z\n`, stderr: "" });

  await waitForGroup(group, onError);

  expect(onError).toHaveBeenCalledTimes(1);
  expect(readProcessTable).toHaveBeenCalledTimes(2);
});

test("macOS requires ESRCH when the group is missing from ps", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });

  const onError = vi.fn();

  readProcessTable.mockResolvedValue({ stdout: "1 S\n", stderr: "" });

  vi.spyOn(process, "kill")
    .mockImplementationOnce(() => {
      throw refused;
    })
    .mockImplementationOnce(() => {
      throw refused;
    })
    .mockImplementation(() => {
      throw gone;
    });

  await waitForGroup(group, onError);

  expect(readProcessTable).toHaveBeenCalledTimes(2);
  expect(onError).not.toHaveBeenCalled();
});

test("on Linux a refused SIGKILL never allows discounting zombies", async () => {
  Object.defineProperty(process, "platform", { value: "linux" });

  vi.spyOn(process, "kill").mockImplementation(() => {
    throw refused;
  });

  const onError = vi.fn();

  await stopGroup(
    group,
    async (mayCheckForZombies) => {
      await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
      expect(mayCheckForZombies()).toBe(false);
    },
    0,
    onError,
  );

  expect(onError).toHaveBeenLastCalledWith(refused);
});
