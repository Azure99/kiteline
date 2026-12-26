import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ReactNode } from "react";
import {
  unconfirmedTerminalCreation,
  type UnconfirmedTerminalCreation,
} from "@kiteline/shared/protocol/client";
import { ErrorDetails, ErrorNotice } from "../components/error-notice";
import { IconButton } from "../components/icon-button";

export function SessionListError({
  error,
  onDismiss,
  describeList = false,
  creationStatus,
}: {
  error: unknown;
  onDismiss(error: unknown): void;
  describeList?: boolean;
  creationStatus?: ReactNode;
}): ReactNode {
  const { t } = useTranslation();
  const creation: UnconfirmedTerminalCreation | undefined = unconfirmedTerminalCreation(error);

  return (
    <>
      <div className="min-w-0 flex-1 break-words">
        {describeList && <p>{t(($) => $.devices.terminalListFailed)}</p>}
        {creation?.startupRejected ? (
          <>
            {t(($) => $.terminal.startupRejected)}
            <ErrorDetails error={error} />
          </>
        ) : (
          <ErrorNotice error={error} />
        )}
        {creation &&
          (creationStatus ? (
            <div className="mt-1 flex flex-wrap items-baseline gap-x-3 text-foreground">
              <strong className="min-w-0">
                {t(($) => $.terminal.creationSession, { id: creation.sessionId })}
              </strong>
              <div className="min-w-0">{creationStatus}</div>
            </div>
          ) : (
            <p className="mt-1 break-all font-mono text-xs">
              {t(($) => $.terminal.sessionId, { id: creation.sessionId })}
            </p>
          ))}
      </div>
      <IconButton label={t(($) => $.common.dismiss)} onClick={() => onDismiss(error)}>
        <X />
      </IconButton>
    </>
  );
}
