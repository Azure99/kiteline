import { AppError, type TextFormat } from "./index.js";

export function decodeText(bytes: Uint8Array): {
  raw: string;
  text: string;
  format: TextFormat;
} {
  if (bytes.includes(0)) {
    throw new AppError(
      "unsupported",
      "Only UTF-8 text without NUL characters can be edited. Download the original file to use it locally.",
    );
  }

  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  let raw: string;

  try {
    raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new AppError("unsupported", "File is not valid UTF-8 text");
  }

  const text = bom ? raw.slice(1) : raw;

  let crlf = 0;
  let lf = 0;
  let cr = 0;

  for (const match of text.matchAll(/\r\n|\r|\n/g)) {
    if (match[0] === "\r\n") {
      crlf++;
    } else if (match[0] === "\r") {
      cr++;
    } else {
      lf++;
    }
  }

  return {
    raw,
    text: text.replace(/\r\n?/g, "\n"),
    format: {
      bom,
      lineEnding: crlf > lf + cr ? "crlf" : "lf",
      mixedLineEndings: cr > 0 || (crlf > 0 && lf > 0),
    },
  };
}

export function encodeText(text: string, format: TextFormat): Uint8Array {
  const content = format.lineEnding === "crlf" ? text.replace(/\n/g, "\r\n") : text;

  return new TextEncoder().encode((format.bom ? "\uFEFF" : "") + content);
}
