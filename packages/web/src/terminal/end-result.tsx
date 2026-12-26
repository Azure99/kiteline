import { useLayoutEffect, useRef, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import type { ScreenLine } from "@kiteline/shared/protocol";
import { ErrorDetails } from "../components/error-notice";
import { cn } from "../lib/utils";
import { apiError } from "../lib/api";
import { onFirstLayout } from "./clipped-screen";
import type { EndResultCheck } from "./use-sessions";

export function EndResultStatus({ result }: { result: EndResultCheck }): ReactElement {
  const { t } = useTranslation();

  switch (result.reason) {
    case "checking":
      return <p>{t(($) => $.terminal.checkingEndResult)}</p>;
    case "missing":
      return <p>{t(($) => $.terminal.missingEndResult)}</p>;
    case "active":
      return <p>{t(($) => $.terminal.noEndResultYet)}</p>;
    case "failed":
      return (
        <>
          <p>{t(($) => $.terminal.endResultFailed)}</p>
          <ErrorDetails error={result.error} />
        </>
      );
  }

  const { exitCode, snapshot, snapshotError } = result;
  const omitted: number = snapshot?.screenOmitted ?? 0;

  return (
    <>
      <p>
        {exitCode === null
          ? t(($) => $.terminal.endedUnknownCode)
          : t(($) => $.terminal.endedCode, { code: exitCode })}
      </p>
      {!snapshot?.screen.length && <p>{t(($) => $.terminal.noFinalScreen)}</p>}
      {omitted > 0 && <p>{t(($) => $.terminal.finalScreenOmitted, { count: omitted })}</p>}
      {snapshotError && !!snapshot?.screen.length && (
        <p>{t(($) => $.terminal.incompleteFinalScreen)}</p>
      )}
      {snapshotError && <ErrorDetails error={apiError(snapshotError)} />}
    </>
  );
}

export function FinalScreen({
  result,
  className,
}: {
  result: EndResultCheck;
  className?: string;
}): ReactElement | null {
  const { t } = useTranslation();

  const screen = useRef<HTMLPreElement>(null);

  useLayoutEffect(() => {
    const element = screen.current;

    if (element) {
      return onFirstLayout(element, () => {
        element.scrollTop = element.scrollHeight;
      });
    }
  }, [result]);

  if (result.reason !== "ended" || !result.snapshot?.screen.length) {
    return null;
  }

  const lines: string[] = result.snapshot.screen.map((line: ScreenLine): string => {
    // Style spans use grid columns. Flattened text has no reliable column offsets for wide
    // or combining characters, so never expose any part of a row with concealed cells.
    if (line.attrs?.some((style) => style.invisible)) {
      return t(($) => $.terminal.hiddenFinalLine);
    }

    return line.text;
  });

  return (
    <pre
      ref={screen}
      tabIndex={0}
      role="region"
      aria-label={t(($) => $.terminal.finalScreen)}
      className={cn(
        "min-h-0 flex-1 overflow-auto px-3 py-2 font-mono text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        className,
      )}
    >
      {lines.join("\n").trimEnd()}
    </pre>
  );
}
