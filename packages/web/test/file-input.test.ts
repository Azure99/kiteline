import { afterEach, expect, test, vi } from "vitest";
import {
  droppedFiles,
  pastedFiles,
  preventFileNavigation,
  type DropData,
} from "../src/files/input";

type TransferData = DropData & { getData(type: string): string };

afterEach(() => vi.unstubAllGlobals());

function transfer(text = "", files = [new File(["image"], "image.png")]): TransferData {
  return {
    files,
    items: files.map(() => ({ webkitGetAsEntry: () => ({ isDirectory: false }) })),
    types: files.length ? ["Files", "text/plain"] : ["text/plain"],
    getData: (type: string) => (type === "text/plain" ? text : ""),
  };
}

test("only files without plain text become paste attachments", () => {
  const data = transfer();

  expect(pastedFiles(data)).toEqual(Array.from(data.files));
  for (const text of ["caption", " ", "https://example.com/"]) {
    expect(pastedFiles(transfer(text))).toBeUndefined();
  }

  expect(pastedFiles(transfer("only text", []))).toBeUndefined();
});

test("file drops accept files and reject a whole batch containing a directory", () => {
  const data = transfer();

  expect(droppedFiles(data)).toEqual({ kind: "files", files: Array.from(data.files) });

  Object.assign(data, {
    items: [...Array.from(data.items), { webkitGetAsEntry: () => ({ isDirectory: true }) }],
  });

  expect(droppedFiles(data)).toEqual({ kind: "directory" });
  expect(droppedFiles(transfer("https://example.com/", []))).toEqual({ kind: "text" });
});

test("page protection blocks file navigation without consuming target handlers or text drops", () => {
  const page = new EventTarget();

  vi.stubGlobal("window", page);
  const stop = preventFileNavigation();
  const handled = vi.fn();

  page.addEventListener("drop", handled);

  const event = (data: DropData) =>
    Object.assign(new Event("drop", { cancelable: true }), {
      dataTransfer: data,
    });

  const file = event(transfer());

  page.dispatchEvent(file);
  expect(file.defaultPrevented).toBe(true);
  expect(handled).toHaveBeenCalledOnce();
  const text = event(transfer("https://example.com/", []));

  page.dispatchEvent(text);
  expect(text.defaultPrevented).toBe(false);
  stop();
  const after = event(transfer());

  page.dispatchEvent(after);
  expect(after.defaultPrevented).toBe(false);
});
