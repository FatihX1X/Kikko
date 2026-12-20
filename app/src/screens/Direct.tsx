import { useEffect, useMemo, useState } from "react";
import { Keypair, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import { fromStroops, submitDirect, toStroops, type AccountResponse, type DirectStage, type TokenSymbol } from "@kikko/sdk";
import { useApp } from "../state";
import { Alert, BackLink, Button, ExplorerLink, Icon, Page, Spinner, Field } from "../components/ui";
import { CoinLogo } from "../components/CoinLogo";
import { ClassicPanel } from "../components/ClassicPanel";
import { RecipientField } from "../components/RecipientField";
import { readBalancesDirect } from "../lib/chainRead";
import { actionContext } from "../lib/signing";
import { displayAmount, errorMessage, normalizeAmount, shortAddress } from "../lib/format";
import { fundWithFriendbot } from "../lib/horizon";
import { tokensOf } from "../lib/tokens";
import { useClassicWallet } from "../lib/useClassicWallet";
import { useMounted } from "../lib/useMounted";
import { signWithWallet } from "../lib/wallet";

const STAGES: Record<DirectStage, string> = {
  simulate: "Checking the transfer with the network…",
  restore: "Waking up stored data first…",
  sign: "Signing with your post-quantum key…",
  fee: "Approve the network fee in your wallet…",
  send: "Sending to Stellar…",
  confirm: "Waiting for confirmation…",
};

type Payer = { kind: "wallet" } | { kind: "temp"; keypair: Keypair; ready: boolean };

/**
 * Withdraws without the Kikko service: the owner signs as usual, and a normal
 * Stellar account submits the transaction and pays the small network fee.
 */
export function Direct() {
  const { session, info, go } = useApp();
  const address = session!.address;
  const mounted = useMounted();
  const w = useClassicWallet(info!);
  const [payer, setPayer] = useState<Payer>({ kind: "wallet" });
  const [payerBusy, setPayerBusy] = useState(false);
  const [payerError, setPayerError] = useState<string | null>(null);
  const [balances, setBalances] = useState<AccountResponse | null>(null);
  const [token, setToken] = useState<TokenSymbol>("XLM");
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [stage, setStage] = useState<DirectStage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hash, setHash] = useState<string | null>(null);
  const testnet = info?.network === "testnet" || /Test SDF/.test(info?.networkPassphrase ?? "");

  async function loadBalances() {
    if (!info) return;
    try {
      const b = await readBalancesDirect(info, address);
      if (mounted.current) setBalances(b);
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    }
  }
  useEffect(() => {
    void loadBalances();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address]);

  async function makeTempPayer() {
    setPayerBusy(true);
    setPayerError(null);
    const kp = Keypair.random();
    setPayer({ kind: "temp", keypair: kp, ready: false });
    try {
      await fundWithFriendbot(kp.publicKey());
      if (mounted.current) setPayer({ kind: "temp", keypair: kp, ready: true });
    } catch (e) {
      if (mounted.current) {
        setPayerError(errorMessage(e));
        setPayer({ kind: "wallet" });
      }
    } finally {
      if (mounted.current) setPayerBusy(false);
    }
  }

  const feePayer = payer.kind === "temp" ? (payer.ready ? payer.keypair.publicKey() : null) : w.account ? w.address : null;
  const balance = balances?.balances[token];

  const toError = useMemo(() => {
    const v = to.trim();
    if (!v) return null;
    if (!StrKey.isValidEd25519PublicKey(v) && !StrKey.isValidContract(v)) return "Enter a valid Stellar address (starts with G or C)";
    if (v === address) return "You cannot send to your own vault";
    return null;
  }, [to, address]);

  const parsed = useMemo(() => {
    if (!amount.trim()) return { stroops: null as string | null, error: null as string | null };
    try {
      const s = toStroops(normalizeAmount(amount));
      if (BigInt(s) <= 0n) return { stroops: null, error: "Amount must be greater than zero" };
      if (balance !== undefined && BigInt(s) > BigInt(balance)) return { stroops: null, error: "More than your balance" };
      return { stroops: s, error: null };
    } catch (e) {
      return { stroops: null, error: errorMessage(e) };
    }
  }, [amount, balance]);

  const valid = !!feePayer && !!to.trim() && !toError && !!parsed.stroops && !stage;

  async function send() {
    if (!valid || !info || !session || !feePayer || !parsed.stroops) return;
    setError(null);
    setHash(null);
    try {
      const signTransaction =
        payer.kind === "temp"
          ? async (xdr: string) => {
              const tx = TransactionBuilder.fromXDR(xdr, info.networkPassphrase);
              tx.sign(payer.keypair);
              return tx.toXDR();
            }
          : (xdr: string) => signWithWallet(xdr, feePayer, info.networkPassphrase);
      const res = await submitDirect(
        { type: "transfer", token, from: address, to: to.trim(), amount: parsed.stroops },
        {
          rpcUrl: info.rpcUrl,
          networkPassphrase: info.networkPassphrase,
          ctx: actionContext(info),
          keypair: session.keypair,
          feePayer,
          signTransaction,
          onStage: (s) => mounted.current && setStage(s),
        },
      );
      if (!mounted.current) return;
      setHash(res.hash);
      setAmount("");
      void loadBalances();
      if (w.address) void w.refresh();
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      if (mounted.current) setStage(null);
    }
  }

  return (
    <Page>
      <div className="panel stack">
        <BackLink onClick={() => go("home")} />
        <div className="panel-head">
          <h2>Withdraw without Kikko</h2>
          <p className="muted">
            Normally Kikko pays the network fee for you. If its service is down, you can still move your money: you sign
            as always, and a normal Stellar account pays the small fee (usually far below 0.1 XLM). This talks to Stellar
            directly.
          </p>
        </div>

        <section className="stack">
          <h3>1. Who pays the fee</h3>
          {payer.kind === "wallet" && <ClassicPanel w={w} />}
          {payer.kind === "temp" && (
            <div className="kv">
              <span>Fee account (temporary)</span>
              {payer.ready ? <code>{shortAddress(payer.keypair.publicKey(), 6, 6)}</code> : <Spinner size={16} />}
            </div>
          )}
          {testnet && payer.kind === "wallet" && !w.address && (
            <button type="button" className="text-btn" disabled={payerBusy} onClick={() => void makeTempPayer()}>
              {payerBusy ? "Creating a fee account…" : "No wallet? Use a free temporary testnet account"}
            </button>
          )}
          {payerError && <Alert kind="error">{payerError}</Alert>}
        </section>

        <section className="stack">
          <h3>2. What to send</h3>
          <div className="field">
            <span className="field-label">Token</span>
            <div className="segmented" role="radiogroup" aria-label="Token">
              {tokensOf(info).map((t) => (
                <button key={t} type="button" role="radio" aria-checked={token === t} className={token === t ? "on" : ""} onClick={() => setToken(t)}>
                  <CoinLogo symbol={t} size={20} decorative />
                  {t}
                </button>
              ))}
            </div>
            <span className="field-hint">In your vault: {balance === undefined ? "…" : `${displayAmount(balance)} ${token}`}</span>
          </div>
          <RecipientField value={to} onChange={setTo} error={toError} exclude={address} />
          <Field label="Amount" error={parsed.error}>
            <div className="input-with-btn">
              <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.0" autoComplete="off" />
              <button type="button" className="chip-btn" disabled={!balance || balance === "0"} onClick={() => balance && setAmount(fromStroops(balance))}>
                Max
              </button>
            </div>
          </Field>
          <p className="muted small">Your daily limit and waiting period still apply, exactly as when Kikko sends for you.</p>
        </section>

        {stage && (
          <div className="inline-busy">
            <Spinner size={16} /> {STAGES[stage]}
          </div>
        )}
        {error && <Alert kind="error">{error}</Alert>}
        {hash && info && (
          <Alert kind="success" title="Sent">
            Your transfer is on Stellar. <ExplorerLink href={`${info.explorer}/tx/${hash}`}>View transaction</ExplorerLink>
          </Alert>
        )}
        <Button block disabled={!valid} busy={!!stage} onClick={() => void send()}>
          <Icon name="shield" size={16} /> Sign &amp; send, I pay the fee
        </Button>
      </div>
    </Page>
  );
}
