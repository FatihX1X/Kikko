import { useEffect, useRef, useState, type ReactNode } from "react";
import { decryptSecret, generateMnemonic, keyFingerprint } from "@kikko/sdk";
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
  SetPassword,
  useOnTabHidden,
  Page,
  AddressChip,
  type IconName,
} from "../components/ui";
import { errorMessage, relativeTime } from "../lib/format";
import { useMounted } from "../lib/useMounted";
import { RELAYER_URL } from "../lib/config";
import { AgentKeys } from "./AgentKeys";
import { connectedApps, disconnectApp } from "../lib/apps";
import { useContacts, type Contact } from "../lib/contacts";
import { IDLE_LOCK_MS } from "../lib/idle";

type View = "main" | "phrase" | "rotate" | "agents" | "apps" | "contacts" | "device" | "about";

export function Settings() {
  const [view, setView] = useState<View>("main");
  const back = () => setView("main");
  // Each sub-page gets its own key, so it rises in like a new screen.
  return (
    <div key={view} className="screen-enter">
      {view === "main" && <Menu onOpen={setView} />}
      {view === "phrase" && (
        <SubPage title="Recovery phrase" text="Re-enter your password to see your 24 words. Make sure no one is watching." onBack={back}>
          <RevealPhrase />
        </SubPage>
      )}
      {view === "rotate" && <Rotate onExit={back} />}
      {view === "agents" && (
        <Page>
          <AgentKeys onBack={back} />
        </Page>
      )}
      {view === "apps" && <ConnectedApps onBack={back} />}
      {view === "contacts" && <Contacts onBack={back} />}
      {view === "device" && <Device onBack={back} />}
      {view === "about" && <About onBack={back} />}
    </div>
  );
}

/* ------------------------------------------------------------------ */

function MenuRow({
  icon,
  title,
  text,
  onClick,
  danger,
}: {
  icon: IconName;
  title: string;
  text: string;
  onClick: () => void;
  danger?: boolean;
}) {
  return (
    <li>
      <button type="button" className={`menu-row${danger ? " menu-row-danger" : ""}`} onClick={onClick}>
        <span className="menu-row-icon">
          <Icon name={icon} size={18} />
        </span>
        <span className="menu-row-body">
          <strong>{title}</strong>
          <span>{text}</span>
        </span>
        <Icon name="chevron" size={16} />
      </button>
    </li>
  );
}

function Menu({ onOpen }: { onOpen: (v: View) => void }) {
  const { go, info } = useApp();
  return (
    <Page>
      <div className="panel stack settings-menu">
        <BackLink onClick={() => go("home")} />
        <div className="panel-head">
          <h2>Settings</h2>
        </div>
        <ul className="menu-list">
          <MenuRow icon="eye" title="Recovery phrase" text="See your 24 words" onClick={() => onOpen("phrase")} />
          <MenuRow icon="refresh" title="Rotate key" text="Switch to a new phrase, same address" onClick={() => onOpen("rotate")} />
          {info?.features?.agents === true && (
            <>
              <MenuRow icon="key" title="Agent keys" text="Let apps spend within limits you set" onClick={() => onOpen("agents")} />
              <MenuRow icon="spark" title="Use with Claude" text="Pay, swap and plan by asking Claude" onClick={() => go("claude")} />
            </>
          )}
          <MenuRow icon="link" title="Connected apps" text="Sites that may ask your vault for approval" onClick={() => onOpen("apps")} />
          <MenuRow icon="book" title="Address book" text="Save the people you send to by name" onClick={() => onOpen("contacts")} />
          {info?.features?.plans === true && (
            <MenuRow icon="move" title="Move account" text="Bring funds over from a normal Stellar wallet" onClick={() => go("migrate")} />
          )}
          <MenuRow icon="wallet" title="Withdraw without Kikko" text="Pay the network fee yourself, works even if Kikko is down" onClick={() => go("direct")} />
          <MenuRow icon="lock" title="This device" text="Lock, or remove the vault from this browser" onClick={() => onOpen("device")} />
          <MenuRow icon="globe" title="About" text="Network and service details" onClick={() => onOpen("about")} />
        </ul>
      </div>
    </Page>
  );
}

function SubPage({ title, text, onBack, children }: { title: string; text?: string; onBack: () => void; children: ReactNode }) {
  return (
    <Page>
      <div className="panel stack">
        <BackLink onClick={onBack}>Settings</BackLink>
        <div className="panel-head">
          <h2>{title}</h2>
          {text && <p className="muted">{text}</p>}
        </div>
        {children}
      </div>
    </Page>
  );
}

function ConnectedApps({ onBack }: { onBack: () => void }) {
  const { go, session } = useApp();
  const mine = () => connectedApps().filter((a) => a.vault === session?.address);
  const [apps, setApps] = useState(mine);
  return (
    <SubPage
      title="Connected apps"
      text="These sites know your vault's address and may ask you to approve something. They cannot move anything on their own. The list stays in this browser only."
      onBack={onBack}
    >
      {apps.length === 0 ? (
        <p className="muted">No apps connected yet.</p>
      ) : (
        <ul className="contact-list">
          {apps.map((a) => (
            <li key={a.origin} className="contact-row">
              <span className="contact-body">
                <strong>{new URL(a.origin).host}</strong>
                <span className="muted small">Connected {relativeTime(new Date(a.at).toISOString())}</span>
              </span>
              <button
                type="button"
                className="chip-btn"
                onClick={() => {
                  disconnectApp(a.origin, a.vault);
                  setApps(mine());
                }}
              >
                Disconnect
              </button>
            </li>
          ))}
        </ul>
      )}
      <Button variant="ghost" onClick={() => go("apps")}>
        How connecting apps works
      </Button>
    </SubPage>
  );
}

function Contacts({ onBack }: { onBack: () => void }) {
  const { session } = useApp();
  const contacts = useContacts();
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [error, setError] = useState<string | null>(null);

  function open(c?: Contact) {
    setEditing(c?.address ?? null);
    setAdding(!c);
    setName(c?.name ?? "");
    setAddress(c?.address ?? "");
    setError(null);
  }
  function close() {
    setEditing(null);
    setAdding(false);
    setError(null);
  }
  function save() {
    if (session && address.trim() === session.address) {
      setError("This is your own vault");
      return;
    }
    try {
      contacts.save(name, address, editing ?? undefined);
      close();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  const form = (
    <form
      className="stack-sm contact-form"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <Field label="Name">
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} placeholder="e.g. Mom" autoComplete="off" />
      </Field>
      <Field label="Address" error={error}>
        <input
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          placeholder="G… or C…"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          autoComplete="off"
          disabled={!!editing}
        />
      </Field>
      <div className="row">
        <Button variant="ghost" type="button" onClick={close}>
          Cancel
        </Button>
        <Button type="submit" disabled={!name.trim() || !address.trim()}>
          Save
        </Button>
      </div>
    </form>
  );

  return (
    <SubPage
      title="Address book"
      text="People you send to often, saved by name. The list stays in this browser only."
      onBack={onBack}
    >
      {contacts.list.length === 0 && !adding && <p className="muted">No contacts yet. Add one here, or save a recipient while you send.</p>}
      {contacts.list.length > 0 && (
        <ul className="contact-list">
          {contacts.list.map((c) =>
            editing === c.address ? (
              <li key={c.address}>{form}</li>
            ) : (
              <li key={c.address} className="contact-row">
                <span className="contact-body">
                  <strong>{c.name}</strong>
                  <AddressChip address={c.address} />
                </span>
                <span className="row">
                  <button type="button" className="chip-btn" onClick={() => open(c)}>
                    Rename
                  </button>
                  <button type="button" className="chip-btn" onClick={() => contacts.remove(c.address)}>
                    Remove
                  </button>
                </span>
              </li>
            ),
          )}
        </ul>
      )}
      {adding ? (
        form
      ) : (
        !editing && (
          <Button variant="ghost" onClick={() => open()}>
            Add a contact
          </Button>
        )
      )}
    </SubPage>
  );
}

function Device({ onBack }: { onBack: () => void }) {
  const { lock, forget, session, vault } = useApp();
  const [confirmForget, setConfirmForget] = useState(false);
  return (
    <SubPage
      title="This device"
      text={`Locking clears your key from memory, and Kikko locks by itself after ${IDLE_LOCK_MS / 60_000} minutes without use. You will need your ${vault?.passkeyOnly ? "passkey" : "password"} to unlock again.`}
      onBack={onBack}
    >
      {session && (
        <div className="kv">
          <span>Key fingerprint</span>
          <code className="fingerprint">{keyFingerprint(session.keypair.publicKey)}</code>
        </div>
      )}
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
            The encrypted phrase is deleted from this device. Your funds remain on Stellar.{" "}
            {vault?.passkeyOnly
              ? "This vault was made with a passkey: you can only get back in with that passkey and the sealed copy on Stellar (see Security), with your trusted people, or with the 24 words if you wrote them down under Settings. Make sure you have one of these first."
              : "You can only get back in with your 24-word recovery phrase, a passkey backup, or your trusted people."}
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
    </SubPage>
  );
}

function About({ onBack }: { onBack: () => void }) {
  const { info, vault } = useApp();
  return (
    <SubPage title="About" onBack={onBack}>
      <div>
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
      </div>
    </SubPage>
  );
}

/* ------------------------------------------------------------------ */

function RevealPhrase() {
  const { vault, revealWithPasskey } = useApp();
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

  async function revealPasskey() {
    if (inflight.current) return;
    inflight.current = true;
    setBusy(true);
    setError(null);
    try {
      const p = await revealWithPasskey();
      if (!mounted.current || document.visibilityState === "hidden") return;
      setPhrase(p);
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      inflight.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <div className="stack">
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
      ) : vault?.passkeyOnly ? (
        <div className="stack">
          {error && <Alert kind="error">{error}</Alert>}
          <div>
            <Button variant="ghost" busy={busy} onClick={() => void revealPasskey()}>
              <Icon name="key" size={16} /> Show with my passkey
            </Button>
          </div>
        </div>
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
    </div>
  );
}

/* ------------------------------------------------------------------ */

type RotatePhase = "intro" | "backup" | "password" | "working" | "done" | "sent" | "unsure";

function Rotate({ onExit }: { onExit: () => void }) {
  const { vault } = useApp();
  if (vault?.passkeyOnly) return <AddPassword onExit={onExit} />;
  return <RotateFlow onExit={onExit} />;
}

/** A passkey-only vault gets a password before anything that needs one. */
function AddPassword({ onExit }: { onExit: () => void }) {
  const { addPassword } = useApp();
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const mounted = useMounted();
  return (
    <SubPage
      title="Add a password first"
      text="Your vault is locked with your passkey only. Rotating the key works with a password, so add one first. Your passkey keeps working too."
      onBack={onExit}
    >
      {done ? (
        <Alert kind="success" title="Password added">
          Your vault now opens with your password or your passkey. Open Rotate key again to continue.
        </Alert>
      ) : (
        <SetPassword
          submitLabel="Confirm with passkey and save"
          error={error}
          onSubmit={async (pw) => {
            setError(null);
            try {
              await addPassword(pw);
              if (mounted.current) setDone(true);
            } catch (e) {
              if (mounted.current) setError(errorMessage(e));
            }
          }}
        />
      )}
    </SubPage>
  );
}

function RotateFlow({ onExit }: { onExit: () => void }) {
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
