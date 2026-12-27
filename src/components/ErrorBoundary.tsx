import { Component, type ErrorInfo, type ReactNode } from "react";

interface ErrorBoundaryProps {
  children: ReactNode;
  label?: string;
  resetKey?: string | number | boolean | null;
  onClose?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[termi] ${this.props.label ?? "panel"} crashed:`, error, info);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render() {
    if (!this.state.error) return this.props.children;

    return (
      <div
        role="alert"
        className="termi-no-drag pointer-events-auto flex w-[280px] max-w-[calc(100vw-32px)] flex-col gap-2 rounded-[10px] border border-[var(--termi-border-strong)] p-3 text-[12px] text-[var(--termi-text)]"
        style={{
          backgroundColor: "var(--termi-chrome-solid)",
          backgroundImage: "var(--termi-panel-glow)",
          boxShadow: "var(--termi-popover-shadow)",
        }}
      >
        <span className="text-[11.5px] font-medium text-[var(--termi-amber-text)]">
          {this.props.label ?? "Panel"} hit an error
        </span>
        <p className="break-words text-[11px] text-[var(--termi-text-muted)]">
          {this.state.error.message || "Unexpected render error."}
        </p>
        <div className="flex items-center justify-end gap-1.5">
          <button
            type="button"
            onClick={() => this.setState({ error: null })}
            className="h-6 rounded border border-[var(--termi-border)] bg-[var(--termi-pill-bg)] px-2 text-[11px] text-[var(--termi-text)] hover:bg-[var(--termi-pill-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
          >
            Retry
          </button>
          <button
            type="button"
            onClick={() => {
              this.setState({ error: null });
              this.props.onClose?.();
            }}
            className="h-6 rounded border border-[var(--termi-border)] px-2 text-[11px] text-[var(--termi-text-muted)] hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
          >
            Close
          </button>
        </div>
      </div>
    );
  }
}
