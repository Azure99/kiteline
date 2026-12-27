import { isUtf8 } from "node:buffer";
import { AppError, type GitPath } from "@kiteline/shared/protocol";
import { agentLimits } from "../limits.js";

export function utf8(bytes: Buffer) {
  if (!isUtf8(bytes)) {
    throw new AppError("unsupported", "Git output is not valid UTF-8; handle it in the terminal");
  }

  return bytes.toString();
}

export function jsonStringPrefix(text: string, budget: number): string {
  if (Buffer.byteLength(JSON.stringify(text)) <= budget) {
    return text;
  }

  let low: number = 0;
  let high: number = text.length;

  while (low < high) {
    const mid: number = Math.ceil((low + high) / 2);

    if (Buffer.byteLength(JSON.stringify(text.slice(0, mid))) <= budget) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  return text.slice(0, low).replace(/[\uD800-\uDBFF]$/, "");
}

export function gitPath(bytes: Buffer, old?: Buffer): GitPath {
  if (isUtf8(bytes) && (!old || isUtf8(old))) {
    return { path: bytes.toString(), ...(old ? { oldPath: old.toString() } : {}) };
  }

  const escaped = (value: Buffer) =>
    Array.from(value, (byte) => `\\x${byte.toString(16).padStart(2, "0")}`).join("");

  return { pathError: old ? `${escaped(old)} -> ${escaped(bytes)}` : escaped(bytes) };
}

export function gitPathKey(path: GitPath) {
  return JSON.stringify([path.path, path.oldPath, path.pathError]);
}

export function literalPathspec(path: string) {
  return `:(top,literal)${path}`;
}

// Escape the first byte even in plain names so Git matches this glob as a file,
// without treating the name as a directory prefix or a submodule boundary.
function leafGlob(path: string): string {
  const escaped = path.replace(/[\\*?[\]]/g, "\\$&");

  return escaped.startsWith("\\") ? escaped : `\\${escaped}`;
}

export function leafPathspecs(paths: string[]) {
  return paths.flatMap((path) => [
    literalPathspec(path),
    `:(top,glob,exclude)${leafGlob(path)}/**`,
  ]);
}

// Excluding descendants of one end would also exclude a rename to or from its child.
export function renamePathspecs(oldPath: string, path: string): string[] {
  return [oldPath, path].map((leaf) => `:(top,glob)${leafGlob(leaf)}`);
}

export function commandLine(bytes: Buffer) {
  return utf8(bytes.at(-1) === 10 ? bytes.subarray(0, -1) : bytes);
}

export class GitRecords {
  private partial = Buffer.alloc(0);
  private readonly separatorByte: number;

  constructor(
    separator: "\0" | "\n",
    private readonly each: (record: Buffer) => void,
  ) {
    this.separatorByte = separator.charCodeAt(0);
  }

  data = (chunk: Buffer) => {
    const bytes = this.partial.length ? Buffer.concat([this.partial, chunk]) : chunk;

    let start = 0;
    let end: number;

    while ((end = bytes.indexOf(this.separatorByte, start)) !== -1) {
      if (end - start > agentLimits.resultBytes) {
        throw new AppError("limit_exceeded", "A Git record exceeds the size limit");
      }

      this.each(bytes.subarray(start, end));
      start = end + 1;
    }

    this.partial = Buffer.from(bytes.subarray(start));
    if (this.partial.length > agentLimits.resultBytes) {
      throw new AppError("limit_exceeded", "A Git record exceeds the size limit");
    }
  };

  end() {
    if (this.partial.length) {
      throw new AppError("io_error", "Git record is incomplete");
    }
  }
}

export class NulRecords extends GitRecords {
  constructor(each: (record: Buffer) => void) {
    super("\0", each);
  }
}
