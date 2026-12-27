import { useLayoutEffect, useRef, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import type { ScreenLine, SnapshotResult, TerminalEndedResult } from "@kiteline/shared/protocol";
import { ErrorDetails } from "../components/error-notice";
import { cn } from "../lib/utils";
import { ApiError, apiError, rpc } from "../lib/api";
import { onFirstLayout } from "./clipped-screen";
import type { TerminalTarget } from "./display";

export type EndResultCheck =
  | { reason: "checking" }
  | { reason: "missing" }
  | { reason: "active" }
  | { reason: "failed"; error: unknown }
  | TerminalEndedResult;

export async function readEndResult(
  { deviceId, workspaceId, sessionId }: TerminalTarget,
  signal?: AbortSignal,
): Promise<EndResultCheck> {
  try {
    const result: SnapshotResult = await rpc(
      deviceId,
      "sessions.snapshot",
      {
        workspaceId,
        sessionId,
        attrs: true,
      },
      signal,
    );

    return result.reason === "ended" ? result : { reason: "active" };
  } catch (error) {
    if (error instanceof ApiError && error.outcome === "failed" && error.code === "not_found") {
      return { reason: "missing" };
    }

    return { reason: "failed", error };
  }
}

export function EndResultStatus({
  result,
  hasPreviousScreen,
}: {
  result: EndResultCheck;
  hasPreviousScreen?: boolean;
}): ReactElement {
  const { t } = useTranslation();
  const previousScreen = hasPreviousScreen && <p>{t(($) => $.terminal.previousScreen)}</p>;

  switch (result.reason) {
    case "checking":
      return <p>{t(($) => $.terminal.checkingEndResult)}</p>;
    case "missing":
      return (
        <>
          <p>{t(($) => $.terminal.missingEndResult)}</p>
          {previousScreen}
        </>
      );
    case "active":
      return <p>{t(($) => $.terminal.noEndResultYet)}</p>;
    case "failed":
      return (
        <>
          <p>{t(($) => $.terminal.endResultFailed)}</p>
          {previousScreen}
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
      {!snapshot?.screen.length && (previousScreen || <p>{t(($) => $.terminal.noFinalScreen)}</p>)}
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
