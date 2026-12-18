import { useTranslation } from "react-i18next";
import { useEffect, useEffectEvent, useRef, useState, type ReactElement } from "react";
import { Copy, ClipboardPaste, X, ExternalLink, FileText, PenLine } from "lucide-react";
import type { Terminal } from "@xterm/xterm";
import { TouchSelection, type SelectionHandles } from "./touch-selection";
import { IconButton } from "../components/icon-button";
import { deviceServiceLink } from "../lib/device-service";
import { ErrorNotice } from "../components/error-notice";
import { copyText } from "../lib/clipboard";
import { terminalFileTarget } from "./file-links";
import { showFile } from "../files/navigation";

const handleSize = 44;
const menuButtonWidth = 44;
const menuHorizontalPadding = 12;

export function TouchControls({
  terminal,
  deviceId,
  deviceName,
  workspaceId,
  workspacePath,
  onTap,
  onPaste,
  onCompose,
}: {
  terminal: Terminal;
  deviceId: string;
  deviceName: string;
  workspaceId: string;
  workspacePath: string;
  onTap: () => void;
  onPaste?: () => Promise<void>;
  onCompose(text: string): void;
}): ReactElement {
  const { t } = useTranslation();

  const [handles, setHandles] = useState<SelectionHandles>();
  const [copying, setCopying] = useState(false);
  const [notice, setNotice] = useState<{ kind: "copied" } | { kind: "error"; error: unknown }>();
  const selection = useRef<TouchSelection>(undefined);
  const layer = useRef<HTMLDivElement>(null);
  const selected = handles ? terminal.getSelection().trim() : "";
  const service = handles ? deviceServiceLink(selected, deviceId) : undefined;
  const link = !service && /^https?:\/\/\S+$/i.test(selected) ? selected : undefined;
  const file = handles ? terminalFileTarget(selected, workspacePath) : undefined;

  const menuButtonCount =
    3 + Number(!!service) + Number(!!link) + Number(!!file) + Number(!!onPaste);

  const menuHalfWidth = (menuButtonCount * menuButtonWidth + menuHorizontalPadding) / 2;
  const tapped = useEffectEvent(onTap);

  useEffect(() => {
    const current = new TouchSelection(terminal, setHandles, tapped);

    selection.current = current;

    // Reconnection can dispose xterm before React cleans up this effect.
    const addon = {
      activate() {},
      dispose() {
        current.dispose();
        selection.current = undefined;
        setHandles(undefined);
        setNotice(undefined);
        setCopying(false);
      },
    };

    terminal.loadAddon(addon);

    return () => addon.dispose();
  }, [terminal]);

  useEffect(() => {
    if (notice?.kind !== "copied") {
      return;
    }

    const timer = setTimeout(() => setNotice(undefined), 1600);

    return () => clearTimeout(timer);
  }, [notice]);

  async function copy() {
    const current = selection.current;
    const text = terminal.getSelection();

    if (!current || !text || copying) {
      return;
    }

    const revision = current.revision;

    setCopying(true);
    try {
      await copyText(text);
      if (selection.current !== current) {
        return;
      }

      if (current.revision === revision) {
        current.cancel();
      }

      setNotice({ kind: "copied" });
    } catch (error) {
      if (selection.current === current) {
        setNotice({ kind: "error", error });
      }
    } finally {
      if (selection.current === current) {
        setCopying(false);
      }
    }
  }

  return (
    <div
      ref={layer}
      className="pointer-events-none absolute inset-0"
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          selection.current?.moveDrag({ x: event.clientX, y: event.clientY - 12 });
        }
      }}
      onPointerUp={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }

        selection.current?.stopDrag(true);
      }}
      onPointerCancel={() => selection.current?.stopDrag(true)}
      onLostPointerCapture={() => selection.current?.stopDrag(true)}
    >
      {handles && (
        <>
          {(["start", "end"] as const).map((side) => {
            const point = handles[side];

            return (
              point && (
                <button
                  key={side}
                  aria-label={
                    side === "start"
                      ? t(($) => $.terminal.selectionStart)
                      : t(($) => $.terminal.selectionEnd)
                  }
                  className="terminal-selection-handle pointer-events-auto"
                  style={{
                    left: Math.max(
                      0,
                      Math.min(window.innerWidth - handleSize, point.x - handleSize / 2),
                    ),
                    top: point.y - 4,
                  }}
                  onPointerDown={(event) => {
                    event.preventDefault();
                    layer.current!.setPointerCapture(event.pointerId);
                    selection.current?.startDrag(side, { x: event.clientX, y: event.clientY - 12 });
                  }}
                >
                  <span />
                </button>
              )
            );
          })}
          <div
            className="terminal-selection-menu pointer-events-auto flex rounded border border-border bg-background text-foreground shadow-md"
            style={{
              left: Math.max(
                menuHalfWidth,
                Math.min(window.innerWidth - menuHalfWidth, handles.menu.x),
              ),
              top: handles.menu.y,
            }}
            onPointerDown={(event) => event.preventDefault()}
          >
            <IconButton
              label={t(($) => $.terminal.copySelected)}
              disabled={copying || !terminal.getSelection()}
              onClick={() => void copy()}
            >
              <Copy />
            </IconButton>
            <IconButton
              label={t(($) => $.terminal.addToCompose)}
              disabled={!terminal.getSelection()}
              onClick={() => {
                const text = terminal.getSelection();

                selection.current?.cancel();
                onCompose(text);
              }}
            >
              <PenLine />
            </IconButton>
            {onPaste && (
              <IconButton label={t(($) => $.terminal.paste)} onClick={() => void onPaste()}>
                <ClipboardPaste />
              </IconButton>
            )}
            <IconButton
              label={t(($) => $.terminal.cancelSelection)}
              onClick={() => selection.current?.cancel()}
            >
              <X />
            </IconButton>
            {service && (
              <IconButton
                label={t(($) => $.devices.openService, { device: deviceName, port: service.port })}
                onClick={() => window.open(service.url, "_blank", "noopener,noreferrer")}
              >
                <ExternalLink />
              </IconButton>
            )}
            {link && (
              <IconButton
                label={t(($) => $.terminal.openLink)}
                onClick={() => window.open(link, "_blank", "noopener,noreferrer")}
              >
                <ExternalLink />
              </IconButton>
            )}
            {file && (
              <IconButton
                label={t(($) => $.terminal.openFile)}
                onClick={() => showFile({ deviceId, workspaceId, path: file.path }, file.line)}
              >
                <FileText />
              </IconButton>
            )}
          </div>
        </>
      )}
      {notice && (
        <div
          role={notice.kind === "copied" ? "status" : "alert"}
          className="absolute bottom-3 left-1/2 z-30 flex max-h-[50%] max-w-[calc(100%_-_24px)] items-start gap-2 overflow-auto rounded border border-border bg-background px-3 py-2 text-sm text-foreground shadow-md [transform:translateX(-50%)]"
          onPointerDown={(event) => event.preventDefault()}
        >
          {notice.kind === "copied" ? (
            t(($) => $.common.copied)
          ) : (
            <>
              <div className="pointer-events-auto min-w-0 break-words">
                <ErrorNotice error={notice.error} />
              </div>
              <IconButton
                className="pointer-events-auto"
                label={t(($) => $.common.dismiss)}
                onClick={() => setNotice(undefined)}
              >
                <X />
              </IconButton>
            </>
          )}
        </div>
      )}
    </div>
  );
}
