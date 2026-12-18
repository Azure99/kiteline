import { limits, type BrowserEvent, type ServerControlMessage } from "@kiteline/shared/protocol";

declare const encoded: unique symbol;

export type EncodedControl = string & { readonly [encoded]: true };

export function encodeControl(
  value: ServerControlMessage | BrowserEvent,
): EncodedControl | undefined {
  const text = JSON.stringify(value);

  if (Buffer.byteLength(text) > limits.controlMessageBytes) {
    return undefined;
  }

  return text as EncodedControl;
}
