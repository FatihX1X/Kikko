import { useCallback, useEffect, useRef, useState } from "react";
import { StrKey } from "@stellar/stellar-sdk";
import {
  decryptSecret,
  encryptSecret,
  generateMnemonic,
  keyHash,
  keypairFromMnemonic,
  toBase64,
  toHex,
  type SecurityResponse,
} from "@kikko/sdk";
import { useApp } from "../state";
import {
  AddressChip,
  Alert,
  BackLink,
  BusyPanel,
  Button,
  CopyButton,
  Field,
  Icon,
  MnemonicBackup,
  Page,
  SetPassword,
  Spinner,
  Stepper,
} from "../components/ui";
import { relayer } from "../lib/config";
import { errorMessage, nextPaint } from "../lib/format";
import { approvalsFor, durationText, recoverLinkFor, recoveryWait, timeLeft } from "../lib/security";
import { clearRecovery, loadRecovery, saveRecovery, type StoredRecovery } from "../lib/storage";
import { useMounted } from "../lib/useMounted";

type Phase = "vault" | "backup" | "password" | "saving" | "status";

/**
 * Lost phrase, or a key someone else has: make a new phrase on this device and ask the vault's
 * trusted people to hand the vault to it. Nothing secret leaves the device:
 * they only approve the new key's hash.
 */
export function Recover() {
  const { go } = useApp();
  const [stored, setStored] = useState<StoredRecovery | null>(() => loadRecovery());
  const [phase, setPhase] = useState<Phase>(stored ? "status" : "vault");
  const [vaultInput, setVaultInput] = useState("");
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mnemonic] = useState(() => generateMnemonic());
  const mounted = useMounted();

  async function checkVault() {
    const vault = vaultInput.trim();
    setError(null);
    if (!StrKey.isValidContract(vault)) {
      setError("Enter your vault's address (starts with C).");
      return;
    }
    setChecking(true);
    try {
      const sec = await relayer.security(vault);
      if (!mounted.current) return;
      if (!sec.guardians) {
        setError("This vault has no trusted people, so it can only be restored with its 24 words or a passkey backup.");
        return;
      }
      setPhase("backup");
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      if (mounted.current) setChecking(false);
    }
  }

  async function save(password: string) {
    setPhase("saving");
    setError(null);
    try {
      await nextPaint();
      const keypair = keypairFromMnemonic(mnemonic);
      const hash = toHex(keyHash(keypair.publicKey));
      keypair.secretKey.fill(0);
      const keystore = await encryptSecret(mnemonic, password);
      const r: StoredRecovery = { vault: vaultInput.trim(), keystore, keyHash: hash };
      if (!saveRecovery(r)) throw new Error("This browser refused to save the recovery. Allow storage and try again.");
      if (!mounted.current) return;
      setStored(r);
      setPhase("status");
    } catch (e) {
      if (!mounted.current) return;
      setError(errorMessage(e));
      setPhase("password");
    }
  }

  if (phase === "status" && stored) {
    return (
      <RecoveryStatus
        recovery={stored}
        onGiveUp={() => {
          clearRecovery();
          setStored(null);
          go("home");
        }}
      />
    );
  }

  return (
    <Page>
      <div className="panel stack">
        {phase !== "saving" && (
          <BackLink
            onClick={() => (phase === "vault" ? go("home") : setPhase(phase === "password" ? "backup" : "vault"))}
          />
        )}
        <Stepper steps={["Your vault", "New phrase", "Password", "Approvals"]} current={phase === "vault" ? 0 : phase === "backup" ? 1 : 2} />

        {phase === "vault" && (
          <>
            <div className="panel-head">
              <h2>Recover with trusted people</h2>
              <p className="muted">
                Lost your 24 words, or does someone else have them? If you named trusted people, they can together hand
                your vault to a new phrase made on this device. You keep your address and funds.
              </p>
            </div>
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault();
                if (!checking) void checkVault();
              }}
            >
              <Field label="Your vault's address" hint="Starts with C. Your trusted people or an old receipt may have it.">
                <input value={vaultInput} onChange={(e) => setVaultInput(e.target.value)} placeholder="C…" spellCheck={false} autoCapitalize="characters" autoComplete="off" />
              </Field>
              {error && <Alert kind="error">{error}</Alert>}
              <Button type="submit" busy={checking} disabled={!vaultInput.trim()} block>
                Continue
              </Button>
            </form>
          </>
        )}

        {phase === "backup" && (
          <>
            <div className="panel-head">
              <h2>Your new recovery phrase</h2>
              <p className="muted">
                Once your trusted people approve, your vault will open with these 24 words. Write them down and keep
                them safe; the old ones will stop working.
              </p>
            </div>
            <MnemonicBackup mnemonic={mnemonic} onConfirmed={() => setPhase("password")} />
          </>
        )}

        {phase === "password" && (
          <>
            <div className="panel-head">
              <h2>Choose a password</h2>
              <p className="muted">It locks the new phrase on this device while you wait for approvals.</p>
            </div>
            <SetPassword submitLabel="Ask my trusted people" error={error} onSubmit={(p) => void save(p)} />
          </>
        )}

        {phase === "saving" && <BusyPanel title="Preparing your new key…" detail="This takes a few seconds." />}
      </div>
    </Page>
  );
}

function RecoveryStatus({ recovery, onGiveUp }: { recovery: StoredRecovery; onGiveUp: () => void }) {
  const { go, createVault, offline } = useApp();
  const [sec, setSec] = useState<SecurityResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmGiveUp, setConfirmGiveUp] = useState(false);
  const [loadedAt, setLoadedAt] = useState(Date.now());
  const [, setTick] = useState(0);
  const mounted = useMounted();
  const inflight = useRef(false);

  const load = useCallback(async () => {
    try {
      const s = await relayer.security(recovery.vault);
      if (!mounted.current) return;
      setSec(s);
      setLoadedAt(Date.now());
      setLoadError(null);
    } catch (e) {
      if (mounted.current) setLoadError(errorMessage(e));
    }
  }, [recovery.vault, mounted]);

  useEffect(() => {
    void load();
    const poll = window.setInterval(() => void load(), 20_000);
    const tick = window.setInterval(() => setTick((t) => t + 1), 5_000);
    return () => {
      window.clearInterval(poll);
      window.clearInterval(tick);
    };
  }, [load]);

  const link = recoverLinkFor({ vault: recovery.vault, keyHash: recovery.keyHash }, window.location.href);
  const now = sec ? sec.now + Math.floor((Date.now() - loadedAt) / 1000) : 0;
  const approvals = sec ? approvalsFor(sec, recovery.keyHash) : { have: 0, need: 0 };
  const pending = sec?.recovery?.keyHash === recovery.keyHash ? sec.recovery : null;
  const wait = pending ? timeLeft(pending.readyAt, now) : null;
  const ready = !!pending && !wait;

  async function finish() {
    if (inflight.current) return;
    inflight.current = true;
    setError(null);
    try {
      setBusy("Checking your password…");
      const mnemonic = await decryptSecret(recovery.keystore, password);
      await nextPaint();
      const keypair = keypairFromMnemonic(mnemonic);
      const publicKey = toBase64(keypair.publicKey);
      keypair.secretKey.fill(0);
      setBusy("Handing your vault to the new key…");
      try {
        await relayer.runOpen({ fn: "finish_recovery", vault: recovery.vault, newPublicKey: publicKey });
      } catch (e) {
        // Someone may have finished it already; saving below checks the key on-chain either way.
        if (!/no recovery waiting/i.test(errorMessage(e))) throw e;
      }
      setBusy("Saving your vault on this device…");
      await createVault(mnemonic, password, { knownAddress: recovery.vault });
      clearRecovery();
      if (mounted.current) go("home");
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      inflight.current = false;
      if (mounted.current) setBusy(null);
    }
  }

  if (busy) {
    return (
      <Page>
        <div className="panel stack">
          <BusyPanel title={busy} detail="Please keep this tab open." />
        </div>
      </Page>
    );
  }

  return (
    <Page>
      <div className="panel stack">
        <BackLink onClick={() => go("home")} />
        <Stepper steps={["Your vault", "New phrase", "Password", "Approvals"]} current={3} />
        <div className="panel-head">
          <h2>Waiting for your trusted people</h2>
          <AddressChip address={recovery.vault} />
        </div>

        {loadError && <Alert kind="error">{loadError}</Alert>}
        {!sec && !loadError && (
          <div className="inline-busy">
            <Spinner size={16} /> Checking approvals…
          </div>
        )}

        {sec && !pending && (
          <>
            <p className="muted">
              Send this link to your trusted people, then call or meet them so they know it is really you. Each of them
              opens it in their own Kikko vault and approves.
            </p>
            <div className="stack center">
              <code className="break address-full pay-link">{link}</code>
              <CopyButton text={link} label="Copy link" />
            </div>
            <div className="kv">
              <span>Approvals</span>
              <strong>
                {approvals.have} of {approvals.need}
              </strong>
            </div>
          </>
        )}

        {pending && wait && (
          <Alert kind="info" title="Approved">
            Enough trusted people approved. The recovery waits {wait} more before it can be finished. Come back then;
            this page keeps your place.
            {sec?.locked && " Until then the vault is locked: nobody can send from it, not even with the old key."}
          </Alert>
        )}

        {ready && (
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              if (password) void finish();
            }}
          >
            <Alert kind="success" title="Ready">
              The wait is over. Enter the password you chose to finish and open your vault with your new phrase.
            </Alert>
            <Field label="Password">
              <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
            {error && <Alert kind="error">{error}</Alert>}
            <Button type="submit" disabled={!password || offline} block>
              <Icon name="key" size={16} /> Finish recovery
            </Button>
          </form>
        )}

        {sec?.guardians && (
          <p className="muted small">
            {sec.guardians.threshold} of {sec.guardians.guardians.length} trusted people must approve; then it waits{" "}
            {durationText(recoveryWait(sec))}.
          </p>
        )}

        {!confirmGiveUp ? (
          <button type="button" className="text-btn" onClick={() => setConfirmGiveUp(true)}>
            Give up this recovery
          </button>
        ) : (
          <div className="stack confirm-box">
            <Alert kind="warn" title="Give up?">
              The new phrase is deleted from this device. Approvals already given stay on the vault, so ask
              your trusted people to take theirs back.
            </Alert>
            <div className="row">
              <Button variant="ghost" onClick={() => setConfirmGiveUp(false)}>
                Keep waiting
              </Button>
              <Button variant="danger" onClick={onGiveUp}>
                Give up
              </Button>
            </div>
          </div>
        )}
      </div>
    </Page>
  );
}
