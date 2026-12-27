import { useEffect, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { gitResultLabel } from "../i18n/git";
import type { WriteResult } from "../lib/events";

const resultDurationMs = 6000;

export function WriteResults(): ReactElement | null {
  const { t } = useTranslation();
  const [results, setResults] = useState<WriteResult[]>([]);

  useEffect(() => {
    const timers = new Set<ReturnType<typeof setTimeout>>();

    const receive = ({ detail }: CustomEvent<WriteResult>): void => {
      setResults((current) => [detail, ...current.filter((item) => item.id !== detail.id)]);
      if (detail.status === "checking") {
        return;
      }

      const timer = setTimeout(() => {
        timers.delete(timer);
        setResults((current) => current.filter((item) => item !== detail));
      }, resultDurationMs);

      timers.add(timer);
    };

    window.addEventListener("kiteline:write-result", receive);

    return () => {
      window.removeEventListener("kiteline:write-result", receive);
      for (const timer of timers) {
        clearTimeout(timer);
      }
    };
  }, []);

  if (!results.length) {
    return null;
  }

  // Dialogs and the mobile drawer cover the workbench. Do not resize the terminal to make room.
  return createPortal(
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed inset-x-3 top-[calc(var(--app-top,0px)+max(0.5rem,env(safe-area-inset-top)))] z-60 mx-auto max-h-28 w-fit max-w-[calc(100%_-_1.5rem)] overflow-auto rounded-md border bg-background px-3 py-2 text-sm text-foreground shadow-md"
    >
      {results.map((result: WriteResult) => (
        <p key={result.id}>
          {result.status === "git"
            ? gitResultLabel(t, result)
            : t(($) => $.writeResult[result.status])}
        </p>
      ))}
    </div>,
    document.body,
  );
}
