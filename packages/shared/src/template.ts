export function renderValues(template: string, values: Record<string, string>) {
  return template.replace(
    new RegExp(Object.keys(values).join("|"), "g"),
    (token) => values[token]!,
  );
}

export const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
// PowerShell also treats these typographic marks as single-quote delimiters.
export const powershellQuote = (value: string): string =>
  `'${value.replaceAll(/['\u2018-\u201b]/g, "$&$&")}'`;
