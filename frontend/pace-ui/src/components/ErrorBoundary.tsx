import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
  /** Optional label so per-route boundaries identify where it failed. */
  boundary?: string;
  fallback?: ReactNode;
}

interface State {
  hasError: boolean;
  message?: string;
}

/**
 * Catches render/lifecycle errors in its subtree so an uncaught
 * exception (a bad field, a lazy-import failure, a hook crash) shows a
 * recoverable message instead of blanking the whole app (#48). Wrap the
 * router once at the top and again per-route around the heavy pages.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false };

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, message: error.message };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[ErrorBoundary]', {
      boundary: this.props.boundary,
      error,
      componentStack: info.componentStack,
    });
  }

  handleReset = () => this.setState({ hasError: false, message: undefined });

  render() {
    if (!this.state.hasError) return this.props.children;
    if (this.props.fallback) return this.props.fallback;

    return (
      <div className="min-h-[400px] flex items-center justify-center p-8">
        <div className="max-w-md text-center space-y-4">
          <h2 className="text-xl font-semibold text-white">
            Something went wrong
          </h2>
          <p className="text-sm text-white/60">
            This view hit an unexpected error. Your session is still
            active — try again, or return to the dashboard.
          </p>
          <div className="flex items-center justify-center gap-3 pt-2">
            <button
              onClick={this.handleReset}
              className="px-4 py-2 rounded-lg bg-[#f5b400] text-[#0b1f3a] text-sm font-medium"
            >
              Try again
            </button>
            <a
              href="/evaluate/"
              className="px-4 py-2 rounded-lg border border-white/15 text-white/80 text-sm"
            >
              Back to dashboard
            </a>
          </div>
        </div>
      </div>
    );
  }
}
