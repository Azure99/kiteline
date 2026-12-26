import {
  AppError,
  optionalString,
  string,
  type FileProgress,
  type RpcMethod,
  type RpcResult,
} from "@kiteline/shared/protocol";
import type { MetadataStore } from "../metadata.js";
import type { Files } from "./index.js";
import type { FileOperations } from "./operations.js";
import { fileSource } from "./paths.js";
import { searchFiles } from "./search.js";

type FileMethod = Extract<RpcMethod, `files.${string}`>;

export function isFileMethod(method: RpcMethod): method is FileMethod {
  return method.startsWith("files.");
}

export async function fileRpc(
  method: FileMethod,
  params: Record<string, unknown>,
  signal: AbortSignal,
  context: {
    files: Files;
    operations: FileOperations;
    runningSignal?: AbortSignal;
    metadata: MetadataStore;
  },
  progress?: (value: FileProgress) => void,
): Promise<RpcResult<FileMethod>> {
  const runBatch = (kind: "copy" | "move" | "delete"): Promise<RpcResult<"files.copy">> =>
    context.operations.run(kind, string(params.workspaceId), params.items, signal, {
      progress,
      runningSignal: context.runningSignal,
    });

  switch (method) {
    case "files.search": {
      if (
        (params.mode !== "name" && params.mode !== "content") ||
        typeof params.includeIgnored !== "boolean" ||
        (params.wholeWord !== undefined && typeof params.wholeWord !== "boolean")
      ) {
        throw new AppError("invalid_argument", "Invalid search parameters");
      }

      return (await searchFiles(
        context.metadata.workspace(string(params.workspaceId)).path,
        params.mode,
        string(params.query, "query"),
        params.includeIgnored,
        signal,
        params.wholeWord === true,
      )) satisfies RpcResult<typeof method>;
    }

    case "files.copy":
      return runBatch("copy");
    case "files.move":
      return runBatch("move");
    case "files.delete":
      return runBatch("delete");
    case "files.list":
      return (await context.files.list(
        string(params.workspaceId),
        string(params.path),
        optionalString(params.cursor),
        signal,
      )) satisfies RpcResult<typeof method>;
    case "files.inspect":
      return (await context.files.inspect(
        string(params.workspaceId),
        string(params.path),
        params.suggestCopyName === true,
        signal,
      )) satisfies RpcResult<typeof method>;
    case "files.create":
      return (await context.files.create(
        string(params.workspaceId),
        string(params.path),
        string(params.kind),
        signal,
      )) satisfies RpcResult<typeof method>;
    case "files.rename":
      return (await context.files.rename(
        string(params.workspaceId),
        fileSource(params.source),
        string(params.newName),
        signal,
      )) satisfies RpcResult<typeof method>;
    default: {
      const unhandled: never = method;

      throw new AppError("unsupported", `Unsupported operation: ${unhandled}`);
    }
  }
}
