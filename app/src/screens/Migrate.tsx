import { useMemo, useRef, useState } from "react";
import { fromStroops } from "@kikko/sdk";
import { CoinLogo } from "../components/CoinLogo";
import { useApp } from "../state";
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
  Stepper,
} from "../components/ui";
import { ClassicPanel } from "../components/ClassicPanel";
import { Create } from "./Create";
import { Restore } from "./Restore";
import { UnlockForm } from "./Unlock";
import { useClassicWallet } from "../lib/useClassicWallet";
import { moveFunds, parseMoveAmount, stageLabel, type MoveItem, type MoveStage } from "../lib/migrate";
import { displayAmount, errorMessage, shortAddress } from "../lib/format";
import { useAccount } from "../lib/useAccount";
import { useMounted } from "../lib/useMounted";

const STEPS = ["Risk", "Wallet", "Vault", "Review", "Done"];

export function Migrate() {
  const { info, vault, session, go, networkMismatch } = useApp();
  const w = useClassicWallet(info!);
  const mounted = useMounted();
  const inflight = useRef(false);
  const [step, setStep] = useState(0);
  const [vaultChoice, setVaultChoice] = useState<"create" | "restore" | null>(null);
  const [stage, setStage] = useState<MoveStage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hash, setHash] = useState<string | null>(null);
  const [movedFrom, setMovedFrom] = useState<string | null>(null);

  const [xlmInput, setXlmInput] = useState("");
  const [usdcInput, setUsdcInput] = useState("");

  const maxXlm = w.amounts?.xlm ?? 0n;
  const maxUsdc = w.amounts?.usdc ?? 0n;
  const hasFunds = maxXlm > 0n || maxUsdc > 0n;
  const hasUsdcLine = w.account?.usdc != null;

  const xlmParsed = useMemo(() => parseMoveAmount(xlmInput, maxXlm, "XLM"), [xlmInput, maxXlm]);
  const usdcParsed = useMemo(() => parseMoveAmount(usdcInput, maxUsdc, "USDC"), [usdcInput, maxUsdc]);
  const xlm = xlmParsed.value;
  const usdc = usdcParsed.value;
  const amountsOk = !xlmParsed.error && !usdcParsed.error && (xlm > 0n || usdc > 0n);

  const summaryText = [xlm > 0n && `${displayAmount(xlm)} XLM`, usdc > 0n && `${displayAmount(usdc)} USDC`]
    .filter(Boolean)
    .join(" and ");

  async function run() {
    if (!info || !w.address || !session || !amountsOk || inflight.current) return;
    if (networkMismatch) {
      setError("This Kikko service points to a different network. Moving funds is turned off.");
      return;
    }
    inflight.current = true;
    setError(null);
    setStage("prepare");
    const items: MoveItem[] = [
      { token: info.tokens.XLM, amount: xlm },
      { token: info.tokens.USDC, amount: usdc },
    ].filter((i) => i.amount > 0n);
    try {
      const res = await moveFunds({
        info,
        from: w.address,
        to: session.address,
        items,
        onStage: (st) => mounted.current && setStage(st),
      });
      if (!mounted.current) return;
      setHash(res.hash);
      setMovedFrom(w.address);
      setStep(4);
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      inflight.current = false;
      if (mounted.current) setStage(null);
    }
  }

  const busy = stage !== null;
  const embedded = step === 2 && !session && !vault && vaultChoice !== null;

  return (
    <Page>
      <div className="panel stack">
        {!busy && !embedded && step < 4 && (
          <BackLink
            onClick={() => {
              if (step === 0) go("home");
              else if (step === 2 && vaultChoice) setVaultChoice(null);
              else setStep(step - 1);
            }}
          />
        )}
        {!embedded && <Stepper steps={STEPS} current={step} />}

        {/* (a) explain the risk */}
        {step === 0 && (
          <>
            <div className="panel-head">
              <h2>Move to a post-quantum vault</h2>
              <p className="lead-sm">
                Your Stellar account is protected by an Ed25519 key, which a quantum computer could
                break. Move your funds to a post-quantum vault in one minute. You choose how much.
              </p>
            </div>
            <ul className="steps-list">
              <li>
                <span>1</span> Connect your current Stellar wallet.
              </li>
              <li>
                <span>2</span> Open or create your Kikko vault.
              </li>
              <li>
                <span>3</span> Choose how much XLM and USDC to move, then approve one transaction.
              </li>
            </ul>
            <Alert kind="info">
              Your wallet pays a tiny network fee for this one transaction. After that, everything
              you do from the vault is gasless.
            </Alert>
            <Button block onClick={() => setStep(1)}>
              Get started
            </Button>
          </>
        )}

        {/* (b) connect and show what moves */}
        {step === 1 && (
          <>
            <div className="panel-head">
              <h2>Connect your Stellar wallet</h2>
              <p className="muted">Choose the account you want to protect.</p>
            </div>
            <ClassicPanel w={w} />
            {w.account && !hasFunds && (
              <Alert kind="warn">
                There is nothing to move yet: after the reserve and fee buffer, this account has no XLM or
                USDC available.
              </Alert>
            )}
            {w.account && hasFunds && (
              <div className="stack">
                <div className="field">
                  <span className="field-label">How much to move</span>
                  <span className="field-hint">
                    Leave a field empty to keep that token where it is. "Max" moves everything that can leave
                    the account.
                  </span>
                </div>
                <AmountField
                  symbol="XLM"
                  value={xlmInput}
                  onChange={setXlmInput}
                  max={maxXlm}
                  error={xlmParsed.error}
                />
                {hasUsdcLine && (
                  <AmountField
                    symbol="USDC"
                    value={usdcInput}
                    onChange={setUsdcInput}
                    max={maxUsdc}
                    error={usdcParsed.error}
                  />
                )}
                {amountsOk && (
                  <div className="move-summary">
                    <span className="muted">Will move</span>
                    <strong>{summaryText}</strong>
                  </div>
                )}
              </div>
            )}
            <Button block disabled={!w.account || !amountsOk} onClick={() => setStep(2)}>
              Continue
            </Button>
          </>
        )}

        {/* (c) make sure there is a vault */}
        {step === 2 && (
          <>
            {session ? (
              <>
                <div className="panel-head">
                  <h2>Your vault is ready</h2>
                  <p className="muted">Funds will arrive in this post-quantum account.</p>
                </div>
                <AddressChip address={session.address} full />
                <Button block onClick={() => setStep(3)}>
                  Continue
                </Button>
              </>
            ) : vault ? (
              <>
                <div className="panel-head">
                  <h2>Unlock your vault</h2>
                  <p className="muted">Enter your password so we know where to send the funds.</p>
                </div>
                <UnlockForm />
              </>
            ) : vaultChoice === "create" ? (
              <Create onDone={() => {
                setVaultChoice(null);
                setStep(3);
              }} onBack={() => setVaultChoice(null)} />
            ) : vaultChoice === "restore" ? (
              <Restore onDone={() => {
                setVaultChoice(null);
                setStep(3);
              }} onBack={() => setVaultChoice(null)} />
            ) : (
              <>
                <div className="panel-head">
                  <h2>You need a Kikko vault first</h2>
                  <p className="muted">Create a new one, or restore one you already have.</p>
                </div>
                <div className="stack">
                  <Button block onClick={() => setVaultChoice("create")}>
                    <Icon name="shield" size={16} /> Create a vault
                  </Button>
                  <Button block variant="ghost" onClick={() => setVaultChoice("restore")}>
                    <Icon name="key" size={16} /> Restore from recovery phrase
                  </Button>
                </div>
              </>
            )}
          </>
        )}

        {/* (d) review and (e) execute */}
        {step === 3 && session && w.address && !busy && (
          <>
            <div className="panel-head">
              <h2>Review</h2>
            </div>
            <div className="move-summary move-big">
              <span className="muted">Move</span>
              <strong>{summaryText}</strong>
              <div className="move-route">
                <div>
                  <span className="muted">From</span>
                  <code>{shortAddress(w.address, 8, 8)}</code>
                </div>
                <Icon name="move" size={20} />
                <div>
                  <span className="muted">To your vault</span>
                  <code>{shortAddress(session.address, 8, 8)}</code>
                </div>
              </div>
            </div>
            <Alert kind="info" title="Paid by your Stellar account">
              This one transaction is signed by your wallet and its tiny network fee (usually under
              0.01 XLM) comes from {shortAddress(w.address)}. We keep a reserve and 1 XLM aside so the
              account stays valid.
            </Alert>
            {error && <Alert kind="error">{error}</Alert>}
            {!amountsOk && (
              <Alert kind="warn">
                The amounts no longer fit this account's balance. Change them before moving.
              </Alert>
            )}
            <Button block onClick={() => void run()} disabled={!amountsOk || networkMismatch}>
              <Icon name="shield" size={16} /> {summaryText ? `Move ${summaryText} to my vault` : "Move to my vault"}
            </Button>
            <Button block variant="quiet" onClick={() => setStep(1)}>
              Change amounts
            </Button>
          </>
        )}
        {step === 3 && busy && stage && (
          <BusyPanel title={stageLabel[stage]} detail="Approve the request in your wallet when it appears." />
        )}

        {step === 4 && hash && session && info && (
          <Done address={session.address} from={movedFrom} hash={hash} explorer={info.explorer} onHome={() => go("home")} />
        )}
      </div>
    </Page>
  );
}

function AmountField({
  symbol,
  value,
  onChange,
  max,
  error,
}: {
  symbol: "XLM" | "USDC";
  value: string;
  onChange: (v: string) => void;
  max: bigint;
  error: string | null;
}) {
  return (
    <Field label={symbol} error={error} hint={`You can move up to ${displayAmount(max)} ${symbol}`}>
      <div className="input-with-btn">
        <input
          inputMode="decimal"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="0.0"
          autoComplete="off"
          aria-label={`${symbol} amount to move`}
          disabled={max <= 0n}
        />
        <button type="button" className="chip-btn" disabled={max <= 0n} onClick={() => onChange(fromStroops(max))}>
          Max
        </button>
      </div>
    </Field>
  );
}

function Done({
  address,
  from,
  hash,
  explorer,
  onHome,
}: {
  address: string;
  from: string | null;
  hash: string;
  explorer: string;
  onHome: () => void;
}) {
  const { data, loading } = useAccount(address, { intervalMs: 5000 });
  return (
    <div className="stack center">
      <div className="success-mark">
        <Icon name="check" size={28} />
      </div>
      <h2>Your funds are in the vault</h2>
      <p className="muted">
        {from ? `Moved from ${shortAddress(from)} to ` : "Moved to "}
        <code>{shortAddress(address)}</code>
      </p>
      <div className="tokens full">
        <div className="token-row">
          <CoinLogo symbol="XLM" />
          <div className="token-name">
            <strong>XLM</strong>
            <span>Vault balance</span>
          </div>
          <div className="token-amount">{data ? displayAmount(data.balances.XLM) : loading ? "…" : "–"}</div>
        </div>
        <div className="token-row">
          <CoinLogo symbol="USDC" />
          <div className="token-name">
            <strong>USDC</strong>
            <span>Vault balance</span>
          </div>
          <div className="token-amount">{data ? displayAmount(data.balances.USDC) : loading ? "…" : "–"}</div>
        </div>
      </div>
      <ExplorerLink href={`${explorer}/tx/${hash}`}>View transaction</ExplorerLink>
      <Button block onClick={onHome}>
        Open my vault
      </Button>
    </div>
  );
}
