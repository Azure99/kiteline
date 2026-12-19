import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import type { ReadHandle } from "../lib/read-controller";
import {
  unconfirmedTerminalCreation,
  type UnconfirmedTerminalCreation,
} from "@kiteline/shared/protocol/client";
import { ErrorDetails, ErrorNotice } from "../components/error-notice";
import { IconButton } from "../components/icon-button";

export type SessionListErrorLocation = "detail" | "terminal" | "comment" | "badge";

interface SessionListErrorHost {
  deviceId: string;
  location: SessionListErrorLocation;
  element: HTMLDivElement;
}

interface BodyIntersection {
  error: unknown;
  visible: boolean;
}

interface ObservedHost {
  host: SessionListErrorHost;
  intersection?: BodyIntersection;
}

export interface SessionListErrorSource {
  error?: unknown;
  read?: { handle: ReadHandle };
}

export interface SessionListErrorPresentation {
  sources: Readonly<Record<string, SessionListErrorSource>>;
  hosts: readonly ObservedHost[];
  mountHost(host: SessionListErrorHost): () => void;
  observeHost(host: SessionListErrorHost, intersection: BodyIntersection | undefined): void;
}

export function useSessionListErrorPresentation(
  sources: Readonly<Record<string, SessionListErrorSource>>,
): SessionListErrorPresentation {
  const [hosts, setHosts] = useState<ObservedHost[]>([]);

  const mountHost = useCallback((host: SessionListErrorHost) => {
    setHosts((previous) => [...previous, { host }]);

    return () => setHosts((previous) => previous.filter((entry) => entry.host !== host));
  }, []);

  const observeHost = useCallback(
    (host: SessionListErrorHost, intersection: BodyIntersection | undefined) => {
      setHosts((previous) =>
        previous.map((entry) => {
          if (entry.host !== host) {
            return entry;
          }

          return { host, intersection };
        }),
      );
    },
    [],
  );

  return { sources, hosts, mountHost, observeHost };
}

const locationOrder: readonly SessionListErrorLocation[] = [
  "detail",
  "terminal",
  "comment",
  "badge",
];

export function SessionListErrorSlot({
  deviceId,
  location,
  presentation,
  className,
}: {
  deviceId: string;
  location: SessionListErrorLocation;
  presentation?: SessionListErrorPresentation;
  className: string;
}): ReactNode {
  const slot = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const mount = presentation?.mountHost;
  const observe = presentation?.observeHost;

  const mountSlot = useCallback(
    (element: HTMLDivElement | null) => {
      slot.current = element;
      if (!element || !mount) {
        return;
      }

      const unmount = mount({ deviceId, location, element });

      return () => {
        slot.current = null;
        unmount();
      };
    },
    [deviceId, location, mount],
  );

  const source = presentation?.sources[deviceId];
  const error = source?.error;
  const deviceHosts = presentation?.hosts.filter((entry) => entry.host.deviceId === deviceId) ?? [];

  const orderedHosts = locationOrder.flatMap((kind) =>
    deviceHosts.filter((entry) => entry.host.location === kind).reverse(),
  );

  const ownEntry = orderedHosts.find((entry) => entry.host.element === slot.current);
  const host = ownEntry?.host;
  let showError = host !== undefined && error !== undefined;

  for (const entry of orderedHosts) {
    if (entry === ownEntry) {
      break;
    }

    const intersection = entry.intersection;

    if (!intersection || intersection.error !== error) {
      showError = false;
      break;
    }

    if (intersection.visible) {
      showError = false;
      break;
    }
  }

  const intersection = ownEntry?.intersection;

  const clipped =
    intersection !== undefined && intersection.error === error && !intersection.visible;

  const hasFollowingHost = ownEntry !== undefined && ownEntry !== orderedHosts.at(-1);
  const hideForHandoff = clipped && hasFollowingHost;

  useLayoutEffect(() => {
    if (!showError || !host || !observe || !content.current) {
      return;
    }

    let active = true;

    const observer = new IntersectionObserver(
      (entries) => {
        const latestEntry = entries.at(-1);

        if (!active || !latestEntry) {
          return;
        }

        observe(host, { error, visible: latestEntry.intersectionRatio > 0 });
      },
      // Crossing from zero-area edge contact into visible text must notify too.
      { threshold: Number.EPSILON },
    );

    observer.observe(content.current);

    return () => {
      active = false;
      observer.disconnect();
      observe(host, undefined);
    };
  }, [error, host, observe, showError]);

  return (
    <div ref={mountSlot} className={className} role="alert">
      {showError && (
        <div
          className="contents"
          // Keep the clipped body's geometry while another location presents the error.
          style={{ visibility: hideForHandoff ? "hidden" : undefined }}
          aria-hidden={hideForHandoff || undefined}
        >
          <SessionListError
            error={error}
            onDismiss={(failure) => source?.read?.handle.dismissError(failure)}
            describeList={location === "detail"}
            contentRef={content}
          />
        </div>
      )}
    </div>
  );
}

export function SessionListError({
  error,
  onDismiss,
  describeList = false,
  creationStatus,
  contentRef,
}: {
  error: unknown;
  onDismiss(error: unknown): void;
  describeList?: boolean;
  creationStatus?: ReactNode;
  contentRef?: Ref<HTMLDivElement>;
}): ReactNode {
  const { t } = useTranslation();
  const creation: UnconfirmedTerminalCreation | undefined = unconfirmedTerminalCreation(error);

  return (
    <>
      <div ref={contentRef} className="min-w-0 flex-1 break-words">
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
