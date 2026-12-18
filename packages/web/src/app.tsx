import { readAuthentication } from "./lib/auth-request";
import { useCallback, useEffect, useState, type ReactElement } from "react";
import { RefreshCw, Terminal } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Auth, type LoginSession } from "./auth";
import { Button } from "./components/ui/button";
import { ErrorNotice } from "./components/error-notice";
import { deferredView } from "./components/deferred-view";
import { ApiError, serverUnreachable } from "./lib/api";
import { returnToService } from "./lib/login-return";
import { useNotificationClick } from "./terminal/system-notifications";
import { useTerminalView } from "./terminal/use-terminal-view";

const Workbench = deferredView(async () => ({ default: (await import("./workbench")).Workbench }), {
  releaseNotice: true,
});

export function App(): ReactElement {
  const { t } = useTranslation();
  const terminalView = useTerminalView();

  useNotificationClick(terminalView.requestView);
  const [session, updateSession] = useState<LoginSession>();
  // Keep Workbench's in-memory drafts while the user reauthenticates.
  const [entered, setEntered] = useState(false);
  const [initialized, setInitialized] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>();

  const setSession = useCallback((value?: LoginSession) => {
    updateSession(value);
    if (value) {
      setEntered(true);
    }
  }, []);

  const loadSession = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      setSession(await readAuthentication<LoginSession>("/api/session"));
      returnToService();
    } catch (error) {
      if (error instanceof ApiError && error.code === "unauthenticated") {
        try {
          setInitialized(
            (await readAuthentication<{ initialized: boolean }>("/api/bootstrap")).initialized,
          );
        } catch (error) {
          setError(error);
        }
      } else {
        setError(error);
      }
    } finally {
      setLoading(false);
    }
  }, [setSession]);

  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  useEffect(() => {
    if (!serverUnreachable(error)) {
      return;
    }

    const retry = (): void => {
      void loadSession();
    };

    const timer = setTimeout(retry, 1500);

    window.addEventListener("online", retry);

    return () => {
      clearTimeout(timer);
      window.removeEventListener("online", retry);
    };
  }, [error, loadSession]);

  const authentication =
    loading || error ? (
      <div className="flex h-[var(--viewport-height)] flex-col items-center justify-center gap-4 bg-muted p-5">
        <Terminal className="text-primary" />
        <div role={error ? "alert" : "status"}>
          {error ? <ErrorNotice error={error} /> : t(($) => $.common.connecting)}
        </div>
        {!!error && (
          <Button onClick={() => void loadSession()}>
            <RefreshCw />
            {t(($) => $.common.retry)}
          </Button>
        )}
      </div>
    ) : (
      <Auth
        initialized={initialized}
        onLogin={() => {
          setInitialized(true);
          void loadSession();
        }}
      />
    );

  return entered ? (
    <Workbench
      session={session}
      setSession={setSession}
      authentication={authentication}
      terminalView={terminalView}
    />
  ) : (
    authentication
  );
}
