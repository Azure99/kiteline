import {
  Component,
  useEffect,
  useState,
  type ComponentType,
  type ReactNode,
  type ReactElement,
} from "react";
import { RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "./ui/button";
import { ErrorNotice } from "./error-notice";
import { ReleaseNotice } from "./release-notice";
import { useResourceRetry } from "../lib/use-resource-retry";
import { useWebCompatible } from "../lib/release";

function Loading() {
  const { t } = useTranslation();

  return (
    <div role="status" className="p-4 text-sm text-muted-foreground">
      {t(($) => $.common.loading)}
    </div>
  );
}

function Failure({
  error,
  releaseNotice = false,
  actions,
  onRetry,
  loadingFailure = false,
}: {
  error: unknown;
  releaseNotice?: boolean;
  actions?: ReactNode;
  onRetry?(): void;
  loadingFailure?: boolean;
}): ReactElement {
  const { t } = useTranslation();
  const compatible = useWebCompatible();

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto bg-background p-4">
      {releaseNotice && <ReleaseNotice />}
      {loadingFailure ? (
        <p role="alert">{t(($) => $.common.viewLoadFailed)}</p>
      ) : (
        <ErrorNotice error={error} />
      )}
      {compatible && (
        <p className="text-sm text-muted-foreground">{t(($) => $.release.reloadDrafts)}</p>
      )}
      {(actions || compatible) && (
        <div className="flex flex-wrap gap-2">
          {actions}
          {onRetry && <Button onClick={onRetry}>{t(($) => $.common.retry)}</Button>}
          {compatible && (
            <Button variant="outline" onClick={() => location.reload()}>
              <RefreshCw />
              {t(($) => $.release.reload)}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

export class ViewBoundary extends Component<
  { children: ReactNode; active: boolean; releaseNotice?: boolean; actions?: ReactNode },
  { failed: boolean; error?: unknown }
> {
  state = { failed: false, error: undefined as unknown };
  static getDerivedStateFromError(error: unknown) {
    return { failed: true, error };
  }

  render() {
    return this.state.failed
      ? this.props.active && (
          <Failure
            error={this.state.error}
            releaseNotice={this.props.releaseNotice}
            actions={this.props.actions}
          />
        )
      : this.props.children;
  }
}
export function deferredView<P extends object>(
  load: () => Promise<{ default: ComponentType<P> }>,
  options: {
    active?: (props: P) => boolean;
    releaseNotice?: boolean;
  } = {},
): (props: P) => ReactElement | null {
  return function DeferredView(props: P) {
    const resourceRetry = useResourceRetry();
    const [attempt, setAttempt] = useState(0);
    const visible = options.active?.(props) ?? true;
    const [opened, setOpened] = useState(visible);

    const [result, setResult] = useState<
      | { kind: "loading" }
      | { kind: "ready"; View: ComponentType<P> }
      | { kind: "failed"; error: unknown }
    >({ kind: "loading" });

    useEffect(() => {
      if (visible) {
        setOpened(true);
      }
    }, [visible]);

    const ready = result.kind === "ready";

    useEffect(() => {
      if (!opened || ready) {
        return;
      }

      let current = true;

      void load().then(
        ({ default: View }) => {
          if (current) {
            setResult({ kind: "ready", View });
          }
        },
        (error: unknown) => {
          if (current) {
            setResult({ kind: "failed", error });
          }
        },
      );

      return () => {
        current = false;
      };
    }, [opened, resourceRetry, attempt, ready]);

    if (!opened) {
      return null;
    }

    let content: ReactElement | null;

    if (result.kind === "ready") {
      content = <result.View {...props} />;
    } else if (!visible) {
      content = null;
    } else if (result.kind === "failed") {
      content = (
        <Failure
          error={result.error}
          releaseNotice={options.releaseNotice}
          loadingFailure
          onRetry={() => setAttempt((value) => value + 1)}
        />
      );
    } else {
      content = <Loading />;
    }

    return (
      <ViewBoundary active={visible} releaseNotice={options.releaseNotice}>
        {content}
      </ViewBoundary>
    );
  };
}
