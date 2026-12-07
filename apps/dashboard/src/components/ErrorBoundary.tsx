import { Component, type ErrorInfo, type ReactNode } from "react";

/**
 * Contains a page that throws while rendering, so the rest of the app (the
 * sidebar, other pages) keeps working. Navigating (a hash change) clears it.
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  private reset = () => this.setState({ error: null });

  componentDidMount() {
    window.addEventListener("hashchange", this.reset);
  }

  componentWillUnmount() {
    window.removeEventListener("hashchange", this.reset);
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("page crashed", error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div role="alert" style={{ background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 8, padding: 16, color: "#991b1b" }}>
        <div style={{ fontWeight: 600, marginBottom: 6 }}>This page failed to render.</div>
        <div style={{ fontSize: 13, marginBottom: 10 }}>{this.state.error.message}</div>
        <button type="button" onClick={this.reset} style={{ cursor: "pointer" }}>Try again</button>
      </div>
    );
  }
}
