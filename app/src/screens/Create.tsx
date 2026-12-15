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
