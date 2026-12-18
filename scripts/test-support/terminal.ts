import { join } from "node:path";

interface ShellQuotes {
  shellQuote: (value: string) => string;
  powershellQuote: (value: string) => string;
}

export function createNodeCommand(
  quotes: ShellQuotes,
  options: { finishShell: boolean },
): (source: string, parameters?: string[]) => string {
  return (source, parameters = []) => {
    const windows = process.platform === "win32";
    const quote = windows ? quotes.powershellQuote : quotes.shellQuote;
    // Encoding preserves JavaScript quotes through Windows PowerShell's native argument handling.
    const script = `eval(Buffer.from('${Buffer.from(source).toString("base64")}','base64').toString())`;
    const args = [process.execPath, "-e", script, ...parameters];
    const invocation = args.map(quote).join(" ");

    if (windows) {
      return `& ${invocation}${options.finishShell ? "; exit $LASTEXITCODE" : ""}`;
    }

    return options.finishShell ? `exec ${invocation}` : invocation;
  };
}

export function powershellPath(): string {
  return join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}
