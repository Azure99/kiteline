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

export function TerminalNotice({
  state,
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

  const screenRetry =
    state.status === "error" && ["limit_exceeded", "timeout", "busy"].includes(code ?? "");

  const missing = !!state.missing || (state.status === "error" && code === "not_found");

  const connectionNotice =
    !compatible ||
    code === "offline" ||
    state.notice === "connectionLost" ||
    state.status === "connecting";

  if (offline && connectionNotice && !notice && !missing && state.status !== "ended") {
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
      data-two-actions={screenRetry && !offline}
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
      {state.status === "error" && !missing && !offline && (
        <>
          <Button
            variant="ghost"
            disabled={recovering || !compatible || offline}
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
              disabled={recovering || !compatible || offline}
              onClick={() => onRestore("screen")}
              title={t(($) => $.terminal.screenOnlyHint)}
            >
              {t(($) => $.terminal.screenOnly)}
            </Button>
          )}
        </>
      )}
      {missing && (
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
