import { useMemo, useRef, useState } from "react";
import { tokensOf } from "../lib/tokens";
import { CoinLogo } from "../components/CoinLogo";
import { fromStroops, toStroops, type TokenSymbol } from "@kikko/sdk";
import { useApp } from "../state";
import {
  Alert,
  BackLink,
  BusyPanel,
  Button,
  ExplorerLink,
  Field,
  Icon,
  Page,
} from "../components/ui";
import { ClassicPanel } from "../components/ClassicPanel";
import { useClassicWallet } from "../lib/useClassicWallet";
import { spendableOf } from "../lib/horizon";
import { moveFunds, stageLabel, type MoveStage } from "../lib/migrate";
import { displayAmount, errorMessage, normalizeAmount, shortAddress } from "../lib/format";
import { useMounted } from "../lib/useMounted";

export function Deposit() {
  const { info, session, go, networkMismatch } = useApp();
  const w = useClassicWallet(info!);
  const to = session!.address;
  const mounted = useMounted();
  const inflight = useRef(false);

  const [token, setToken] = useState<TokenSymbol>("XLM");
  const [amount, setAmount] = useState("");
  const [stage, setStage] = useState<MoveStage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hash, setHash] = useState<string | null>(null);
  const [moved, setMoved] = useState<{ token: TokenSymbol; amount: string } | null>(null);

  const max = w.amounts ? spendableOf(w.amounts, token) : 0n;

  const parsed = useMemo(() => {
    if (!amount.trim()) return { value: null as bigint | null, error: null as string | null };
    try {
      const v = BigInt(toStroops(normalizeAmount(amount)));
      if (v <= 0n) return { value: null, error: "Amount must be greater than zero" };
      if (v > max) return { value: null, error: `More than you can move (${displayAmount(max)} ${token})` };
      return { value: v, error: null };
    } catch (e) {
      return { value: null, error: errorMessage(e) };
    }
  }, [amount, max, token]);

  async function run() {
    if (!info || !w.address || parsed.value === null || inflight.current) return;
    if (networkMismatch) {
      setError("This Kikko service points to a different network. Moving funds is turned off.");
      return;
    }
    inflight.current = true;
    setError(null);
    setStage("prepare");
    try {
      const res = await moveFunds({
        info,
        from: w.address,
        to,
        items: [{ token: info.tokens[token], amount: parsed.value }],
        onStage: (st) => mounted.current && setStage(st),
      });
      if (!mounted.current) return;
      setMoved({ token, amount: parsed.value.toString() });
      setHash(res.hash);
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      inflight.current = false;
      if (mounted.current) setStage(null);
    }
  }

  return (
    <Page>
      <div className="panel stack">
        {!stage && !hash && <BackLink onClick={() => go("home")} />}

        {stage && <BusyPanel title={stageLabel[stage]} detail="Approve the request in your wallet when it appears." />}

        {!stage && !hash && (
          <>
            <div className="panel-head">
              <h2>Deposit</h2>
              <p className="muted">
                Move funds from a normal Stellar account into your vault <code>{shortAddress(to)}</code> in
                one transaction.
              </p>
            </div>

            <ClassicPanel w={w} />

            {w.account && w.amounts && (
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  void run();
                }}
              >
                <div className="field">
                  <span className="field-label">Token</span>
                  <div className="segmented" role="radiogroup" aria-label="Token">
                    {tokensOf(info).map((t) => (
                      <button
                        key={t}
                        type="button"
                        role="radio"
                        aria-checked={token === t}
                        className={token === t ? "on" : ""}
                        onClick={() => {
                          setToken(t);
                          setAmount("");
                        }}
                      >
                        <CoinLogo symbol={t} size={20} decorative />
                        {t}
                      </button>
                    ))}
                  </div>
                </div>
                <Field label="Amount" error={parsed.error}>
                  <div className="input-with-btn">
                    <input
                      inputMode="decimal"
                      value={amount}
                      onChange={(e) => setAmount(e.target.value)}
                      placeholder="0.0"
                      autoComplete="off"
                    />
                    <button
                      type="button"
                      className="chip-btn"
                      disabled={max <= 0n}
                      onClick={() => setAmount(fromStroops(max))}
                    >
                      Max
                    </button>
                  </div>
                </Field>
                <Alert kind="info">
                  This transaction is signed by your Stellar wallet and paid by that account (a tiny
                  fee, usually under 0.01 XLM). Afterwards your vault pays nothing for its own
                  transactions.
                </Alert>
                {error && <Alert kind="error">{error}</Alert>}
                <Button type="submit" disabled={parsed.value === null || networkMismatch} block>
                  Deposit {parsed.value !== null ? `${displayAmount(parsed.value)} ${token}` : ""}
                </Button>
              </form>
            )}
          </>
        )}

        {hash && moved && info && (
          <div className="stack center">
            <div className="success-mark">
              <Icon name="check" size={28} />
            </div>
            <h2>Deposited</h2>
            <p className="muted">
              {displayAmount(moved.amount)} {moved.token} is now in your vault.
            </p>
            <ExplorerLink href={`${info.explorer}/tx/${hash}`}>View transaction</ExplorerLink>
            <Button block onClick={() => go("home")}>
              Back to vault
            </Button>
          </div>
        )}
      </div>
    </Page>
  );
}
