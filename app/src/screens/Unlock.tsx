import { useRef, useState } from "react";
import { useApp } from "../state";
import { Alert, AddressChip, Button, Field, Icon, Page } from "../components/ui";
import { errorMessage } from "../lib/format";
import { useMounted } from "../lib/useMounted";

/** Password form that unlocks the stored vault. Also used inside the migration wizard. */
export function UnlockForm({ onUnlocked }: { onUnlocked?: () => void }) {
  const { vault, unlock, unlockWithPasskey, forget } = useApp();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmForget, setConfirmForget] = useState(false);
  const mounted = useMounted();
  const inflight = useRef(false);

  async function submit() {
    if (inflight.current) return;
    inflight.current = true;
    setBusy(true);
    setError(null);
    try {
      await unlock(password);
      if (!mounted.current) return;
      setPassword("");
      onUnlocked?.();
    } catch (e) {
      if (mounted.current) {
        setError(errorMessage(e));
        setBusy(false);
      }
    } finally {
      inflight.current = false;
    }
  }

  async function withPasskey() {
    if (inflight.current) return;
    inflight.current = true;
    setBusy(true);
    setError(null);
    try {
      await unlockWithPasskey();
      if (!mounted.current) return;
      onUnlocked?.();
    } catch (e) {
      if (mounted.current) {
        setError(errorMessage(e));
        setBusy(false);
      }
    } finally {
      inflight.current = false;
    }
  }

  return (
    <div className="stack">
      {vault?.passkey && (
        <Button block busy={busy} onClick={() => void withPasskey()}>
          <Icon name="key" size={16} /> Unlock with fingerprint, face or passkey
        </Button>
      )}
      {vault && (
        <div className="kv">
          <span>Vault</span>
          <AddressChip address={vault.address} />
        </div>
      )}
      {vault?.passkeyOnly && error && <Alert kind="error">{error}</Alert>}
      {!vault?.passkeyOnly && (
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (password && !busy) void submit();
        }}
      >
        <Field label="Password">
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={busy}
            autoFocus
          />
        </Field>
        {error && <Alert kind="error">{error}</Alert>}
        <Button type="submit" busy={busy} disabled={!password} block>
          <Icon name="lock" size={16} /> Unlock
        </Button>
      </form>
      )}

      {!confirmForget ? (
        <button type="button" className="text-btn" onClick={() => setConfirmForget(true)} disabled={busy}>
          Forget this device
        </button>
      ) : (
        <div className="stack confirm-box">
          <Alert kind="warn" title="Remove the vault from this device?">
            The encrypted phrase is deleted from this browser. Your funds stay on Stellar, and you can
            get them back only with your 24-word recovery phrase.
          </Alert>
          <div className="row">
            <Button variant="ghost" onClick={() => setConfirmForget(false)}>
              Cancel
            </Button>
            <Button variant="danger" onClick={forget}>
              Forget this device
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

export function Unlock() {
  const { vault } = useApp();
  return (
    <Page>
      <div className="panel narrow stack">
        <div className="panel-head">
          <h2>Welcome back</h2>
          <p className="muted">
            {vault?.passkeyOnly
              ? "Unlock with your passkey. Your key is only held in memory while it is unlocked."
              : "Enter your password to unlock your vault. Your key is only held in memory while it is unlocked."}
          </p>
        </div>
        <UnlockForm />
      </div>
    </Page>
  );
}
