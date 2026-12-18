import {
  stripBidiControls,
  terminalNoticeTitleBytes,
  terminalNoticeBodyBytes,
  type TerminalNotice,
} from "@kiteline/shared/protocol";

export function limitTerminalNotice(notice: TerminalNotice): TerminalNotice {
  return {
    ...notice,
    title: noticeText(notice.title, terminalNoticeTitleBytes),
    body: noticeText(notice.body, terminalNoticeBodyBytes),
  };
}

function noticeText(text: string, maximum: number): string {
  const cleaned = stripBidiControls(text);
  let bytes = 0;
  let end = 0;

  for (const character of cleaned) {
    bytes += Buffer.byteLength(character);
    if (bytes > maximum) {
      break;
    }

    end += character.length;
  }

  return cleaned.slice(0, end);
}

export function terminalNotice(code: number, body: string): TerminalNotice | undefined {
  if (code === 9) {
    if (body === "4" || body.startsWith("4;")) {
      return;
    }

    // ConEmu's current directory and prompt start markers are not notifications.
    if (body === "9" || body.startsWith("9;") || body === "12" || body.startsWith("12;")) {
      return;
    }

    return { title: "", body: noticeText(body, terminalNoticeBodyBytes) };
  }

  if (code === 777 && body.startsWith("notify;")) {
    const separator = body.indexOf(";", 7);

    if (separator === -1) {
      return;
    }

    return {
      title: noticeText(body.slice(7, separator), terminalNoticeTitleBytes),
      body: noticeText(body.slice(separator + 1), terminalNoticeBodyBytes),
    };
  }
}
