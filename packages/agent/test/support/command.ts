import { powershellQuote, shellQuote } from "@kiteline/shared/template";
import { createNodeCommand } from "../../../../scripts/test-support/terminal.ts";

export const nodeCommand = createNodeCommand(
  { powershellQuote, shellQuote },
  { finishShell: true },
);
