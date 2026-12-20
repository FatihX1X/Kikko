import { useRef, useState } from "react";
import { generateMnemonic } from "@kikko/sdk";
import { useApp, vaultStageLabel, type VaultStage } from "../state";
import {
  AddressChip,
  BackLink,
  BusyPanel,
  Button,
  ExplorerLink,
  Icon,
  MnemonicBackup,
  Page,
  SetPassword,
  Stepper,
} from "../components/ui";
import { errorMessage } from "../lib/format";
import { useMounted } from "../lib/useMounted";
import { passkeysAvailable } from "../lib/passkey";
import { Alert } from "../components/ui";

type Phase = "backup" | "password" | "creating" | "done";

/**
 * Create flow: generate phrase -> verify -> password -> deploy.
 * With `onDone` it runs embedded (inside the migration wizard).
 */
export function Create({ onDone, onBack }: { onDone?: () => void; onBack?: () => void }) {
  const { go, info, createVault } = useApp();
  const [mnemonic] = useState(() => generateMnemonic());
  const [phase, setPhase] = useState<Phase>("backup");
  const [stage, setStage] = useState<VaultStage>("derive");
  const [error, setError] = useState<string | null>(null);
  const [address, setAddress] = useState<string | null>(null);
  const mounted = useMounted();
  const inflight = useRef(false);

  async function create(password: string) {
    if (inflight.current) return;
    inflight.current = true;
    setError(null);
    setPhase("creating");
    try {
      const created = await createVault(mnemonic, password, {
        onStage: (st) => mounted.current && setStage(st),
      });
      if (!mounted.current) return;
      setAddress(created);
      setPhase("done");
    } catch (e) {
      if (!mounted.current) return;
      setError(errorMessage(e));
      setPhase("password");
    } finally {
      inflight.current = false;
    }
  }

  const body = (
    <div className="panel stack">
      {phase !== "done" && phase !== "creating" && (
        <BackLink
          onClick={() => {
            if (phase === "password") setPhase("backup");
            else if (onBack) onBack();
            else go("home");
          }}
        />
      )}
      <Stepper
        steps={["Recovery phrase", "Password", "Vault"]}
        current={phase === "backup" ? 0 : phase === "password" ? 1 : phase === "creating" ? 2 : 3}
      />

      {phase === "backup" && (
        <>
          <div className="panel-head">
            <h2>Your recovery phrase</h2>
            <p className="muted">
              These 24 words generate your post-quantum key. They are created here, in your browser,
              and never sent anywhere.
            </p>
          </div>
          <MnemonicBackup mnemonic={mnemonic} onConfirmed={() => setPhase("password")} />
        </>
      )}

      {phase === "password" && (
        <>
          <div className="panel-head">
            <h2>Choose a password</h2>
            <p className="muted">
              It locks the recovery phrase stored in this browser. You will need it every time you
              open your vault on this device.
            </p>
          </div>
          <SetPassword submitLabel="Create my vault" error={error} onSubmit={create} />
        </>
      )}

      {phase === "creating" && (
        <BusyPanel
          title={vaultStageLabel[stage]}
          detail="Generating a post-quantum key can take a few seconds. Please keep this tab open."
        />
      )}

      {phase === "done" && address && (
        <div className="stack center">
          <div className="success-mark">
            <Icon name="check" size={28} />
          </div>
          <h2>Your vault is ready</h2>
          <p className="muted">
            This account can only be moved with your ML-DSA signature. There is no Ed25519 key behind it.
          </p>
          <AddressChip address={address} full />
          {info && <ExplorerLink href={`${info.explorer}/contract/${address}`}>View on explorer</ExplorerLink>}
          <Button block onClick={() => (onDone ? onDone() : go("home"))}>
            {onDone ? "Continue" : "Open my vault"}
          </Button>
        </div>
      )}
    </div>
  );

  return onDone ? body : <Page>{body}</Page>;
}

type QuickPhase = "intro" | "creating" | "done";

/**
 * Quick setup with a passkey: no words to write down and no password. The
 * phrase is made and sealed with the passkey, and a copy of the sealed phrase
 * goes on the vault, so the same passkey can restore it on another device.
 */
export function QuickCreate() {
  const { go, info, quickCreateVault } = useApp();
  const [phase, setPhase] = useState<QuickPhase>("intro");
  const [stage, setStage] = useState<VaultStage>("derive");
  const [error, setError] = useState<string | null>(null);
  const [address, setAddress] = useState<string | null>(null);
  const [backupFailed, setBackupFailed] = useState(false);
  const mounted = useMounted();
  const inflight = useRef(false);
  const supported = passkeysAvailable();

  async function start() {
    if (inflight.current) return;
    inflight.current = true;
    setError(null);
    setPhase("creating");
    try {
      const res = await quickCreateVault((st) => mounted.current && setStage(st));
      if (!mounted.current) return;
      setAddress(res.address);
      setBackupFailed(!res.backedUp);
      setPhase("done");
    } catch (e) {
      if (!mounted.current) return;
      setError(errorMessage(e));
      setPhase("intro");
    } finally {
      inflight.current = false;
    }
  }

  return (
    <Page>
      <div className="panel stack">
        {phase === "intro" && (
          <>
            <BackLink onClick={() => go("home")} />
            <div className="panel-head">
              <h2>Quick start with a passkey</h2>
              <p className="muted">
                Your fingerprint, face or phone protects the vault. No 24 words to write down and no password to
                remember. You can still see your words later in Settings.
              </p>
            </div>
            <ul className="checklist">
              <li>
                <Icon name="check" size={16} /> Unlock with your fingerprint, face or device PIN
              </li>
              <li>
                <Icon name="check" size={16} /> A sealed copy is stored on your vault, so the same passkey restores it on a
                new device
              </li>
              <li>
                <Icon name="check" size={16} /> The key is still post-quantum; the passkey only unlocks it
              </li>
            </ul>
            {!supported && <Alert kind="warn">This browser does not support passkeys. Use “Create a vault” instead.</Alert>}
            {error && <Alert kind="error">{error}</Alert>}
            <Button block disabled={!supported} onClick={() => void start()}>
              <Icon name="key" size={16} /> Create my vault with a passkey
            </Button>
            <button type="button" className="text-btn" onClick={() => go("create")}>
              I prefer 24 words and a password
            </button>
          </>
        )}

        {phase === "creating" && (
          <BusyPanel
            title={vaultStageLabel[stage]}
            detail={stage === "passkey" ? "Confirm with your fingerprint, face or PIN when your device asks." : "Please keep this tab open."}
          />
        )}

        {phase === "done" && address && (
          <div className="stack center">
            <div className="success-mark">
              <Icon name="check" size={28} />
            </div>
            <h2>Your vault is ready</h2>
            <p className="muted">Next time, unlock it with your passkey.</p>
            <AddressChip address={address} full />
            {backupFailed && (
              <Alert kind="warn" title="The on-chain copy was not saved">
                Your vault works, but the passkey cannot restore it on another device yet. Open Security and choose
                “Back up with my passkey” to try again.
              </Alert>
            )}
            {info && <ExplorerLink href={`${info.explorer}/contract/${address}`}>View on explorer</ExplorerLink>}
            <Button block onClick={() => go("home")}>
              Open my vault
            </Button>
          </div>
        )}
      </div>
    </Page>
  );
}
