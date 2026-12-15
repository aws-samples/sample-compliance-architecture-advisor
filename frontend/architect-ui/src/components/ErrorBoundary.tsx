import { Component, type ErrorInfo, type ReactNode } from 'react'

interface Props {
  children: ReactNode
  boundary?: string
  fallback?: ReactNode
}

interface State {
  hasError: boolean
}

/**
 * Catches render/lifecycle errors so an uncaught exception (a missing
 * field, a mermaid crash, a lazy-import failure) shows a recoverable
 * message instead of a white screen (#48).
 */
export default class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false }

  static getDerivedStateFromError(): State {
    return { hasError: true }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[ErrorBoundary]', {
      boundary: this.props.boundary,
      error,
      componentStack: info.componentStack,
    })
  }

  handleReset = () => this.setState({ hasError: false })

  render() {
    if (!this.state.hasError) return this.props.children
    if (this.props.fallback) return this.props.fallback

    return (
      <div style={{ minHeight: '60vh', display: 'grid', placeItems: 'center', padding: 24 }}>
        <div style={{ maxWidth: 440, textAlign: 'center' }}>
          <h2 style={{ marginBottom: 8 }}>Something went wrong</h2>
          <p style={{ color: 'var(--muted)', marginBottom: 20 }}>
            This view hit an unexpected error. Your session is still active , 
            try again, or go back to start a new request.
          </p>
          <div style={{ display: 'flex', gap: 12, justifyContent: 'center' }}>
            <button onClick={this.handleReset}>Try again</button>
            <a className="btn btn-secondary" href="/architect/">Back to start</a>
          </div>
        </div>
      </div>
    )
  }
}
