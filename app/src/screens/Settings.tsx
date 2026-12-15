import { useEffect, useRef, useState } from "react";
import { decryptSecret, generateMnemonic } from "@kikko/sdk";
import { useApp } from "../state";
import {
  Alert,
  BackLink,
  BusyPanel,
  Button,
  ExplorerLink,
  Field,
  Icon,
  MnemonicBackup,
  MnemonicGrid,
  useOnTabHidden,
  Page,
  AddressChip,
} from "../components/ui";
import { errorMessage } from "../lib/format";
import { useMounted } from "../lib/useMounted";
import { RELAYER_URL } from "../lib/config";
import { AgentKeys } from "./AgentKeys";

type View = "main" | "rotate";

export function Settings() {
  const [view, setView] = useState<View>("main");
  return view === "rotate" ? <Rotate onExit={() => setView("main")} /> : <Main onRotate={() => setView("rotate")} />;
}

/* ------------------------------------------------------------------ */

function Main({ onRotate }: { onRotate: () => void }) {
  const { go, lock, forget, info, vault } = useApp();
  const [confirmForget, setConfirmForget] = useState(false);

  return (
    <Page>
      <div className="stack">
        <div className="panel stack">
          <BackLink onClick={() => go("home")} />
          <div className="panel-head">
            <h2>Settings</h2>
          </div>
        </div>

        <RevealPhrase />

        <section className="panel stack">
          <div className="panel-head">
            <h3>Rotate key</h3>
            <p className="muted">
              Switch your vault to a brand-new recovery phrase and key. Your address and funds stay the
              same. The old phrase stops working.
            </p>
          </div>
          <div>
            <Button variant="ghost" onClick={onRotate}>
              <Icon name="refresh" size={16} /> Rotate key
            </Button>
          </div>
        </section>

        {info?.features?.agents === true && <AgentKeys />}

        <section className="panel stack">
          <div className="panel-head">
            <h3>This device</h3>
            <p className="muted">Locking clears your key from memory. You will need your password to unlock again.</p>
          </div>
          <div className="row">
            <Button variant="ghost" onClick={lock}>
              <Icon name="lock" size={16} /> Lock now
            </Button>
            {!confirmForget && (
              <Button variant="danger" onClick={() => setConfirmForget(true)}>
                Forget this device
              </Button>
            )}
          </div>
          {confirmForget && (
            <div className="stack confirm-box">
              <Alert kind="warn" title="Remove the vault from this browser?">
                The encrypted phrase is deleted from this device. Your funds remain on Stellar, and you
                can only get back in with your 24-word recovery phrase.
              </Alert>
              <div className="row">
                <Button variant="ghost" onClick={() => setConfirmForget(false)}>
                  Cancel
                </Button>
                <Button variant="danger" onClick={forget}>
                  Yes, forget this device
                </Button>
              </div>
            </div>
          )}
        </section>

        <section className="panel stack">
          <div className="panel-head">
            <h3>About</h3>
          </div>
          {vault && (
            <div className="kv">
              <span>Vault</span>
              <AddressChip address={vault.address} />
            </div>
          )}
          <div className="kv">
            <span>Network</span>
            <span>{info?.network ?? "–"}</span>
          </div>
          <div className="kv">
            <span>Relayer</span>
            <code className="break">{RELAYER_URL}</code>
          </div>
          {info && (
            <div className="kv">
              <span>Factory</span>
              <AddressChip address={info.factory} />
            </div>
          )}
        </section>
      </div>
    </Page>
  );
}

/* ------------------------------------------------------------------ */

function RevealPhrase() {
  const { vault } = useApp();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [phrase, setPhrase] = useState<string | null>(null);
  const mounted = useMounted();
  const inflight = useRef(false);

  // The phrase never stays on screen for long.
  useEffect(() => {
    if (!phrase) return;
    const id = window.setTimeout(() => setPhrase(null), 60_000);
    return () => window.clearTimeout(id);
  }, [phrase]);
  useEffect(() => () => setPhrase(null), []);
  useOnTabHidden(() => setPhrase(null));

  async function reveal() {
    if (!vault || inflight.current) return;
    inflight.current = true;
    setBusy(true);
    setError(null);
    try {
      const p = await decryptSecret(vault.keystore, password);
      if (!mounted.current || document.visibilityState === "hidden") return;
      setPhrase(p);
      setPassword("");
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      inflight.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <section className="panel stack">
      <div className="panel-head">
        <h3>Recovery phrase</h3>
        <p className="muted">Re-enter your password to see your 24 words. Make sure no one is watching.</p>
      </div>
      {phrase ? (
        <>
          <MnemonicGrid mnemonic={phrase} />
          <p className="muted small">Hidden automatically after 60 seconds.</p>
          <div>
            <Button variant="ghost" onClick={() => setPhrase(null)}>
              Hide
            </Button>
          </div>
        </>
      ) : (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (password && !busy) void reveal();
          }}
        >
          <Field label="Password">
            <input
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={busy}
            />
          </Field>
          {error && <Alert kind="error">{error}</Alert>}
          <div>
            <Button type="submit" variant="ghost" busy={busy} disabled={!password}>
              <Icon name="eye" size={16} /> Reveal recovery phrase
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ */

type RotatePhase = "intro" | "backup" | "password" | "working" | "done" | "sent" | "unsure";

function Rotate({ onExit }: { onExit: () => void }) {
  const { rotateKey, go, info, networkMismatch } = useApp();
  const [sentHash, setSentHash] = useState<string | null>(null);
  const [phase, setPhase] = useState<RotatePhase>("intro");
  const [mnemonic, setMnemonic] = useState("");
  const [password, setPassword] = useState("");
  const [status, setStatus] = useState("");
  const [error, setError] = useState<string | null>(null);
  const mounted = useMounted();
  const inflight = useRef(false);

  async function run() {
    if (inflight.current) return;
    inflight.current = true;
    setError(null);
    setPhase("working");
    try {
      const res = await rotateKey(mnemonic, password, (t) => mounted.current && setStatus(t));
      if (!mounted.current) return;
      setPassword("");
      setMnemonic("");
      if (res.status === "pending") setSentHash(res.hash);
      setPhase(res.status === "done" ? "done" : res.status === "pending" ? "sent" : "unsure");
    } catch (e) {
      if (!mounted.current) return;
      setError(errorMessage(e));
      setPhase("password");
    } finally {
      inflight.current = false;
    }
  }

  return (
    <Page>
      <div className="panel stack">
        {phase !== "working" && phase !== "done" && phase !== "sent" && phase !== "unsure" && (
          <BackLink
            onClick={() => {
              if (phase === "password") setPhase("backup");
              else if (phase === "backup") setPhase("intro");
              else onExit();
            }}
          />
        )}

        {phase === "intro" && (
          <>
            <div className="panel-head">
              <h2>Rotate your key</h2>
              <p className="muted">
                A new 24-word phrase will control this same vault. Everything stays at the same
                address.
              </p>
            </div>
            <Alert kind="warn" title="The old phrase stops working">
              Once the rotation is confirmed, anyone holding your old recovery phrase can no longer move
              your funds, and neither can you. Keep only the new phrase.
            </Alert>
            <Button
              block
              onClick={() => {
                setMnemonic(generateMnemonic());
                setPhase("backup");
              }}
            >
              Generate a new phrase
            </Button>
          </>
        )}

        {phase === "backup" && (
          <>
            <div className="panel-head">
              <h2>Your new recovery phrase</h2>
            </div>
            <MnemonicBackup mnemonic={mnemonic} onConfirmed={() => setPhase("password")} />
          </>
        )}

        {phase === "password" && (
          <>
            <div className="panel-head">
              <h2>Confirm with your password</h2>
              <p className="muted">
                The rotation is signed with your current key. Your password then encrypts the new phrase on
                this device.
              </p>
            </div>
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault();
                if (password) void run();
              }}
            >
              <Field label="Password">
                <input
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoFocus
                />
              </Field>
              {networkMismatch && (
                <Alert kind="error">This Kikko service points to a different network. Rotating is turned off.</Alert>
              )}
              {error && <Alert kind="error">{error}</Alert>}
              <Button type="submit" disabled={!password || networkMismatch} block>
                <Icon name="refresh" size={16} /> Rotate key
              </Button>
            </form>
          </>
        )}

        {phase === "working" && (
          <BusyPanel title={status || "Rotating…"} detail="Do not close this tab until it finishes." />
        )}

        {phase === "sent" && (
          <div className="stack center">
            <h2>Submitted — waiting for confirmation</h2>
            <Alert kind="info">
              Your key change was sent but is not confirmed yet. Do not start another one. Your new phrase is
              saved safely on this device; the next time you unlock, the app uses whichever key Stellar
              has.
            </Alert>
            {sentHash && info && <ExplorerLink href={`${info.explorer}/tx/${sentHash}`}>View transaction</ExplorerLink>}
            <Button block onClick={() => go("home")}>
              Back to vault
            </Button>
          </div>
        )}

        {phase === "unsure" && (
          <div className="stack center">
            <h2>We could not confirm your key change</h2>
            <Alert kind="warn">
              The reply was lost after your request was sent, so the key may or may not have changed. Check
              your activity list before trying again. Your new phrase is saved on this device, and the next
              time you unlock, the app uses whichever key Stellar has.
            </Alert>
            <Button block onClick={() => go("home")}>
              Back to vault
            </Button>
          </div>
        )}

        {phase === "done" && (
          <div className="stack center">
            <div className="success-mark">
              <Icon name="check" size={28} />
            </div>
            <h2>Key rotated</h2>
            <p className="muted">
              Your vault now answers to the new recovery phrase. The old phrase no longer works, and this
              device has been updated.
            </p>
            <Button block onClick={() => go("home")}>
              Back to vault
            </Button>
          </div>
        )}
      </div>
    </Page>
  );
}
