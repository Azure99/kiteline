export const terminalNoticeTitleBytes = 192;
export const terminalNoticeBodyBytes = 2048;

export function stripBidiControls(text: string): string {
  return text.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
}
