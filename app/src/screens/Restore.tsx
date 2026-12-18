import { useRef, useState } from "react";
import { keypairFromMnemonic, normalizeMnemonic, validateMnemonic } from "@kikko/sdk";
import { useApp, vaultStageLabel, type VaultStage } from "../state";
import {
  Alert,
  AddressChip,
  BackLink,
  BusyPanel,
  Button,
  ExplorerLink,
  Field,
  Icon,
  Page,
  SetPassword,
  Stepper,
} from "../components/ui";
import { errorMessage, nextPaint } from "../lib/format";
import { useMounted } from "../lib/useMounted";
import { relayer } from "../lib/config";
import { verifyVaultOnChain } from "../lib/chainRead";

type Phase = "phrase" | "lookup" | "found" | "missing" | "saving" | "done";

/** Restore flow. With `onDone` it runs embedded (inside the migration wizard). */
export function Restore({ onDone, onBack }: { onDone?: () => void; onBack?: () => void }) {
  const { go, info, createVault, openPasskeyBackup } = useApp();
  const [fromPasskey, setFromPasskey] = useState<Awaited<ReturnType<typeof openPasskeyBackup>> | null>(null);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [text, setText] = useState("");
  const [phase, setPhase] = useState<Phase>("phrase");
  const [stage, setStage] = useState<VaultStage>("derive");
  const [foundAddress, setFoundAddress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [address, setAddress] = useState<string | null>(null);
  const mounted = useMounted();
  const inflight = useRef(false);

  const normalized = normalizeMnemonic(text);
  const count = normalized ? normalized.split(" ").length : 0;
  const valid = validateMnemonic(text);
  const showInvalid = count === 24 && !valid;

  async function lookup() {
    if (inflight.current) return;
    inflight.current = true;
    setError(null);
    setPhase("lookup");
    let keypair: ReturnType<typeof keypairFromMnemonic> | null = null;
    try {
      await nextPaint();
      keypair = keypairFromMnemonic(normalized);
      const res = await relayer.lookup(keypair.publicKey);
      if (res.address && info) {
        // Do not trust the service's answer: the vault must exist on-chain and use this key.
        await verifyVaultOnChain(info, res.address, keypair.publicKey);
      }
      if (!mounted.current) return;
      if (res.address) {
        setFoundAddress(res.address);
        setPhase("found");
      } else {
        setPhase("missing");
      }
    } catch (e) {
      if (!mounted.current) return;
      setError(errorMessage(e));
      setPhase("phrase");
    } finally {
      keypair?.secretKey.fill(0);
      inflight.current = false;
    }
  }

  async function restoreWithPasskey() {
    if (inflight.current) return;
    inflight.current = true;
    setError(null);
    setPasskeyBusy(true);
    try {
      const found = await openPasskeyBackup();
      if (!mounted.current) return;
      setFromPasskey(found);
      setFoundAddress(found.address);
      setPhase("found");
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      inflight.current = false;
      if (mounted.current) setPasskeyBusy(false);
    }
  }

  async function save(password: string) {
    if (inflight.current) return;
    inflight.current = true;
    setError(null);
    const previous: Phase = foundAddress ? "found" : "missing";
    setPhase("saving");
    try {
      const created = await createVault(fromPasskey?.mnemonic ?? normalized, password, {
        knownAddress: foundAddress ?? undefined,
        passkey: fromPasskey?.passkey,
        onStage: (st) => mounted.current && setStage(st),
      });
      if (mounted.current) setAddress(created);
      if (mounted.current) setPhase("done");
    } catch (e) {
      if (!mounted.current) return;
      setError(errorMessage(e));
      setPhase(previous);
    } finally {
      inflight.current = false;
    }
  }

  const back = () => {
    if (phase === "found" || phase === "missing") {
      setFromPasskey(null);
      setFoundAddress(null);
      setPhase("phrase");
    }
    else if (onBack) onBack();
    else go("home");
  };

  const body = (
    <div className="panel stack">
      {phase !== "lookup" && phase !== "saving" && phase !== "done" && <BackLink onClick={back} />}

      {phase === "phrase" && (
        <>
          <div className="panel-head">
            <h2>Restore your vault</h2>
            <p className="muted">
              Enter your 24-word recovery phrase. Your key is derived on this device, and the phrase
              is never sent anywhere.
            </p>
          </div>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              if (valid) void lookup();
            }}
          >
            <Field
              label="Recovery phrase"
              hint={`${count} of 24 words`}
              error={showInvalid ? "This is not a valid recovery phrase. Check each word." : null}
            >
              <textarea
                rows={5}
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="word1 word2 word3 …"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoComplete="off"
                autoFocus
              />
            </Field>
            {error && <Alert kind="error">{error}</Alert>}
            <Button type="submit" disabled={!valid} block>
              Find my vault
            </Button>
          </form>
          <div className="or-divider">
            <span>or</span>
          </div>
          <Button variant="ghost" block busy={passkeyBusy} onClick={() => void restoreWithPasskey()}>
            <Icon name="key" size={16} /> Restore with my passkey
          </Button>
          <p className="muted small">
            Works if you backed up your vault with a passkey in Security. Your passkey syncs through your phone or
            password manager.
          </p>
        </>
      )}

      {phase === "lookup" && (
        <BusyPanel title="Looking for your vault…" detail="Deriving your key and searching Stellar." />
      )}

      {phase === "found" && foundAddress && (
        <>
          <Stepper steps={["Phrase", "Password", "Vault"]} current={1} />
          <div className="panel-head">
            <h2>We found your vault</h2>
            <AddressChip address={foundAddress} />
          </div>
          <p className="muted">Choose a password to protect the recovery phrase on this device.</p>
          <SetPassword submitLabel="Restore my vault" error={error} onSubmit={save} />
        </>
      )}

      {phase === "missing" && (
        <>
          <Stepper steps={["Phrase", "Password", "Vault"]} current={1} />
          <div className="panel-head">
            <h2>No vault found for this phrase</h2>
          </div>
          <Alert kind="warn">
            This recovery phrase is valid, but no Kikko vault exists for it yet. If you expected one,
            go back and check the words. Otherwise you can create a new vault with this phrase.
          </Alert>
          <SetPassword submitLabel="Create a vault with this phrase" error={error} onSubmit={save} />
        </>
      )}

      {phase === "saving" && (
        <BusyPanel
          title={vaultStageLabel[stage]}
          detail="This can take a few seconds. Please keep this tab open."
        />
      )}

      {phase === "done" && address && (
        <div className="stack center">
          <div className="success-mark">
            <Icon name="check" size={28} />
          </div>
          <h2>Vault restored</h2>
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
