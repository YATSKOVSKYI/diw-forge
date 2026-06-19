// App-level error boundary.
//
// A thrown error during React render/commit used to unmount the whole tree →
// blank white window with no information.  This boundary catches it, shows the
// message, and offers a recovery, so a visualization bug can never white-screen
// the app silently.

import { Component, type ErrorInfo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

interface Props {
  children: ReactNode;
}
interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Uncaught UI error:", error, info.componentStack);
  }

  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    return <ErrorFallback error={error} onRecover={() => this.setState({ error: null })} />;
  }
}

function ErrorFallback({ error, onRecover }: { error: Error; onRecover: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-background/95 backdrop-blur-md p-6">
      <div className="max-w-[520px] w-full rounded-2xl border border-destructive/30 bg-background/90 p-5 shadow-2xl">
        <h2 className="text-[15px] font-semibold text-destructive mb-2">{t("error.title")}</h2>
        <p className="text-[12px] text-muted-foreground mb-3">
          {t("error.description")}
        </p>
        <pre className="text-[10px] font-mono text-foreground/80 bg-muted/20 rounded-lg p-3 max-h-48 overflow-auto whitespace-pre-wrap break-words">
          {error.message}
          {error.stack ? `\n\n${error.stack}` : ""}
        </pre>
        <div className="flex gap-2 mt-4">
          <button
            type="button"
            onClick={onRecover}
            className="h-8 px-3 rounded-lg bg-primary text-primary-foreground text-[12px] font-medium hover:bg-primary/90"
          >
            {t("error.recover")}
          </button>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="h-8 px-3 rounded-lg border border-border bg-card/40 text-[12px] font-medium hover:bg-accent/60"
          >
            {t("error.reload")}
          </button>
        </div>
      </div>
    </div>
  );
}
