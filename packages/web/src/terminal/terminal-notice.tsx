import { useBrowserConnection } from "../devices/use-device-connection-status";
import { deviceDisplayState } from "../devices/device-display-state";
import { useState, type ReactNode, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { RefreshCw, X } from "lucide-react";
import { ErrorDetails, ErrorNotice } from "../components/error-notice";
import { IconButton } from "../components/icon-button";
import { Button } from "../components/ui/button";
import { ApiError } from "../lib/api";
import type { DisplayState } from "./display";
import type { EndResultCheck } from "./use-sessions";
import { EndResultStatus } from "./end-result";

export function TerminalNotice({
  state,
  endResult,
  deviceId,
  notice,
  recovering,
  compatible,
  onRecover,
  onRestore,
  onClose,
  onDismiss,
}: {
  state: DisplayState;
  endResult?: EndResultCheck;
  deviceId: string;
  notice: unknown;
  recovering: boolean;
  compatible: boolean;
  onRecover(): Promise<void>;
  onRestore(history: "retained" | "screen"): void;
  onClose(): void;
  onDismiss(): void;
}): ReactElement | null {
  const { t } = useTranslation();
  const { devices, status } = useBrowserConnection();
  const device = devices?.find((entry) => entry.id === deviceId);
  const offline = !!device && !deviceDisplayState(device, status).operable;
  const [dismissedState, setDismissedState] = useState<DisplayState>();
  const readyNoticeDismissed = state.status === "ready" && dismissedState === state;
  const code = state.error instanceof ApiError ? state.error.code : undefined;
  const missing: boolean = !!state.missing || (state.status === "error" && code === "not_found");

  const retryAttachment: boolean =
    state.status === "error" && !offline && !missing && endResult?.reason !== "checking";

  const screenRetry: boolean =
    retryAttachment && ["limit_exceeded", "timeout", "busy"].includes(code ?? "");

  const connectionNotice =
    !compatible ||
    code === "offline" ||
    state.notice === "connectionLost" ||
    state.status === "connecting";

  const showLocalFeedback: boolean = !!notice || !!endResult || missing || state.status === "ended";

  if (offline && connectionNotice && !showLocalFeedback) {
    return null;
  }

  if (compatible && readyNoticeDismissed && !notice) {
    return null;
  }

  if (
    compatible &&
    state.status === "ready" &&
    !state.error &&
    !state.notice &&
    !state.historyGap &&
    !state.historyLimited &&
    !notice
  ) {
    return null;
  }

  let message: ReactNode;

  if (notice) {
    message = <ErrorNotice error={notice} />;
  } else if (endResult) {
    message = (
      <>
        {missing && endResult.reason !== "ended" && <p>{t(($) => $.terminal.sessionNotFound)}</p>}
        {code === "busy" && endResult.reason !== "checking" && <ErrorNotice error={state.error} />}
        <EndResultStatus result={endResult} />
      </>
    );
  } else if (missing) {
    message = t(($) => $.terminal.endedMissing);
  } else if (state.status === "ended") {
    message =
      state.exitCode == null
        ? t(($) => $.terminal.ended)
        : t(($) => $.terminal.endedCode, { code: state.exitCode });
  } else if (!compatible) {
    message = t(($) => $.common.disconnected);
  } else if (code === "offline" || state.notice === "connectionLost") {
    message = (
      <>
        {t(($) => $.common.disconnected)}
        {!!state.error && <ErrorDetails error={state.error} />}
      </>
    );
  } else if (state.error) {
    message = <ErrorNotice error={state.error} />;
  } else if (state.notice) {
    message = t(($) => $.terminal[state.notice!]);
  } else if (state.status === "connecting") {
    message = t(($) => $.common.connecting);
  } else if (state.historyGap && state.historyLimited) {
    message = t(($) => $.terminal.historyGapLimited);
  } else if (state.historyGap) {
    message = t(($) => $.terminal.historyGap);
  } else if (state.historyLimited) {
    message = t(($) => $.terminal.historyLimited);
  }

  function recoveryLabel(): string {
    if (recovering) {
      return t(($) => $.terminal.recovering);
    }

    return code === "recording_unavailable"
      ? t(($) => $.terminal.recover)
      : t(($) => $.terminal.reconnect);
  }

  return (
    <div
      className="terminal-notice flex flex-wrap items-start gap-2 px-3 py-1 text-xs"
      data-two-actions={screenRetry}
      data-compact={
        !notice &&
        !missing &&
        !state.error &&
        !state.notice &&
        (state.status === "ended" || state.status === "connecting")
      }
      role="status"
    >
      <div className="min-w-0 flex-1 break-words">{message}</div>
      {retryAttachment && (
        <>
          <Button
            variant="ghost"
            disabled={recovering || !compatible}
            onClick={() =>
              code === "recording_unavailable" ? void onRecover() : onRestore("retained")
            }
          >
            <RefreshCw />
            {recoveryLabel()}
          </Button>
          {screenRetry && (
            <Button
              variant="ghost"
              disabled={recovering || !compatible}
              onClick={() => onRestore("screen")}
              title={t(($) => $.terminal.screenOnlyHint)}
            >
              {t(($) => $.terminal.screenOnly)}
            </Button>
          )}
        </>
      )}
      {(missing || endResult?.reason === "ended") && (
        <Button variant="ghost" onClick={onClose}>
          <X />
          {t(($) => $.terminal.closeDisplay)}
        </Button>
      )}
      {(!!notice || (compatible && state.status === "ready")) && (
        <IconButton
          label={t(($) => $.common.dismiss)}
          onClick={() => {
            if (notice) {
              onDismiss();
            } else {
              setDismissedState(state);
            }
          }}
        >
          <X />
        </IconButton>
      )}
    </div>
  );
}
