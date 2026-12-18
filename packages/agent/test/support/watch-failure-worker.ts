import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { workerData } from "node:worker_threads";

export type WatchFailureWorkerInput =
  | { scenario: "quota"; quotaPath: string }
  | { scenario: "throw" }
  | { scenario: "exit" };

const input: WatchFailureWorkerInput = workerData;

if (input.scenario === "throw") {
  throw new Error("watch fixture failed");
}

if (input.scenario === "exit") {
  process.exit(0);
}

const quotaPath: string = input.quotaPath;

fs.readFileSync = new Proxy(fs.readFileSync, {
  apply(
    readFile: typeof fs.readFileSync,
    _thisArgument: unknown,
    argumentsList: Parameters<typeof fs.readFileSync>,
  ): ReturnType<typeof fs.readFileSync> {
    const [path, options] = argumentsList;

    if (path === "/proc/sys/fs/inotify/max_user_watches") {
      return readFile(quotaPath, options);
    }

    return readFile(path, options);
  },
});

syncBuiltinESMExports();
await import("../../dist/watch-worker.js");
