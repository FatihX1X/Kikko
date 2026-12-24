import { Component, type ReactNode } from "react";

/** Shown instead of an empty page when a screen breaks unexpectedly. Nothing on the vault is lost by it. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="crash">
        <h1>Something went wrong on this page</h1>
        <p className="muted">
          Your vault and your funds are not affected: they are on Stellar, and your key stays encrypted on this device.
          If you were sending something, look at your activity before trying again.
        </p>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => {
            // Without the link in the address bar, so a broken one does not lead back here.
            window.history.replaceState(null, "", window.location.pathname);
            window.location.reload();
          }}
        >
          Reload Kikko
        </button>
      </main>
    );
  }
}
