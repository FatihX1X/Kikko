import { useCallback, useEffect, useMemo, useState } from "react";
import { toStroops, type SwapPoolResponse, type TokenSymbol, type SwapToken } from "@kikko/sdk";
import { CoinLogo } from "../components/CoinLogo";
import { useApp } from "../state";
import { Alert, BackLink, BusyPanel, Button, ExplorerLink, Field, Icon, Page, Spinner } from "../components/ui";
import { relayer } from "../lib/config";
import { displayAmount, errorMessage, normalizeAmount } from "../lib/format";
import { formatPrice, formatUsd, percentOf, sharePercent, SLIPPAGE_BPS, usdValue } from "../lib/swap";
import { useAccount } from "../lib/useAccount";
import { useMounted } from "../lib/useMounted";
import { useOwnerAction } from "../lib/useOwnerAction";

type Tab = "swap" | "pool";

/** Switches between swapping and providing liquidity. */
export function PoolTabs({ tab, onTab }: { tab: Tab; onTab: (t: Tab) => void }) {
  return (
    <div className="segmented pool-tabs" role="tablist" aria-label="Swap or provide liquidity">
      {(
        [
          ["swap", "Swap"],
          ["pool", "Provide liquidity"],
        ] as [Tab, string][]
      ).map(([t, label]) => (
        <button
          key={t}
          type="button"
          role="tab"
          aria-selected={tab === t}
          className={tab === t ? "on" : ""}
          onClick={() => onTab(t)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/** The least of `amount` accepted after a price move of at most 1%. */
const floor = (amount: bigint) => (amount * BigInt(10_000 - SLIPPAGE_BPS)) / 10_000n;

function parseOptional(input: string, balance: string | undefined, symbol: TokenSymbol) {
  if (!input.trim()) return { value: 0n, error: null as string | null };
  try {
    const v = BigInt(toStroops(normalizeAmount(input)));
    if (v < 0n) return { value: 0n, error: "Amount cannot be negative" };
    if (balance !== undefined && v > BigInt(balance)) return { value: 0n, error: `More than your ${symbol} balance` };
    return { value: v, error: null };
  } catch (e) {
    return { value: 0n, error: errorMessage(e) };
  }
}

/** Anyone can add XLM, USDC or both to the swap pool and earn its fees. */
export function Liquidity({ onTab }: { onTab: (t: Tab) => void }) {
  const { session, info, go, offline, networkMismatch } = useApp();
  const address = session!.address;
  const { data, refresh } = useAccount(address);
  const owner = useOwnerAction();
  const mounted = useMounted();

  const [pool, setPool] = useState<SwapPoolResponse | null>(null);
  const [poolError, setPoolError] = useState<string | null>(null);
  const [xlm, setXlm] = useState("");
  const [usdc, setUsdc] = useState("");
  const [preview, setPreview] = useState<bigint | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [percent, setPercent] = useState(100);
  const [done, setDone] = useState<{ hash: string; what: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const p = await relayer.swapPool(address);
      if (mounted.current) {
        setPool(p);
        setPoolError(null);
      }
    } catch (e) {
      if (mounted.current) setPoolError(errorMessage(e));
    }
  }, [address, mounted]);

  useEffect(() => {
    void load();
  }, [load]);

  const inXlm = useMemo(() => parseOptional(xlm, data?.balances.XLM, "XLM"), [xlm, data]);
  const inUsdc = useMemo(() => parseOptional(usdc, data?.balances.USDC, "USDC"), [usdc, data]);
  const depositing = !inXlm.error && !inUsdc.error && (inXlm.value > 0n || inUsdc.value > 0n);

  // Shares for the amounts entered, shortly after they stop changing.
  useEffect(() => {
    setPreview(null);
    setPreviewError(null);
    if (!depositing || offline) return;
    let cancelled = false;
    const id = window.setTimeout(() => {
      relayer
        .depositQuote(inXlm.value.toString(), inUsdc.value.toString())
        .then((q) => !cancelled && setPreview(BigInt(q.shares)))
        .catch((e) => !cancelled && setPreviewError(errorMessage(e)));
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
  }, [depositing, inXlm.value, inUsdc.value, offline]);

  const value = (amounts: Record<SwapToken, string | bigint>) =>
    pool ? usdValue(amounts.XLM, pool.prices.XLM) + usdValue(amounts.USDC, pool.prices.USDC) : 0n;

  const mine = pool?.account;
  const held = mine ? BigInt(mine.shares) : 0n;
  const outShares = percentOf(held, percent);
  const outXlm = mine ? percentOf(mine.withdraw.XLM, percent) : 0n;
  const outUsdc = mine ? percentOf(mine.withdraw.USDC, percent) : 0n;
  const blocked = offline || networkMismatch || owner.busy;

  async function add() {
    if (!preview || blocked) return;
    const res = await owner.run({
      type: "addLiquidity",
      account: address,
      amountXlm: inXlm.value.toString(),
      amountUsdc: inUsdc.value.toString(),
      minShares: floor(preview).toString(),
    });
    if (res && mounted.current) {
      const parts = [
        inXlm.value > 0n ? `${displayAmount(inXlm.value)} XLM` : "",
        inUsdc.value > 0n ? `${displayAmount(inUsdc.value)} USDC` : "",
      ].filter(Boolean);
      setDone({ hash: res.hash, what: `Added ${parts.join(" and ")} to the pool` });
      setXlm("");
      setUsdc("");
      void refresh();
      void load();
    }
  }

  async function remove() {
    if (outShares <= 0n || blocked) return;
    const res = await owner.run({
      type: "removeLiquidity",
      account: address,
      shares: outShares.toString(),
      minXlm: floor(outXlm).toString(),
      minUsdc: floor(outUsdc).toString(),
    });
    if (res && mounted.current) {
      setDone({
        hash: res.hash,
        what: `Took about ${displayAmount(outXlm)} XLM and ${displayAmount(outUsdc)} USDC out of the pool`,
      });
      void refresh();
      void load();
    }
  }

  if (owner.busy) {
    return (
      <Page>
        <div className="panel stack">
          <BusyPanel title="Signing and sending…" detail="Signing with your post-quantum key, then the relayer submits it to Stellar." />
        </div>
      </Page>
    );
  }

  return (
    <Page>
      <div className="panel stack">
        <BackLink onClick={() => go("home")} />
        <PoolTabs tab="pool" onTab={onTab} />

        {done && info && (
          <div className="stack center">
            <div className="success-mark">
              <Icon name="check" size={28} />
            </div>
            <h2>Done</h2>
            <p className="muted">{done.what}.</p>
            <ExplorerLink href={`${info.explorer}/tx/${done.hash}`}>View transaction</ExplorerLink>
            <Button variant="ghost" onClick={() => setDone(null)}>
              Back to the pool
            </Button>
          </div>
        )}

        {owner.unsure && (
          <Alert kind="warn" title="We could not confirm this">
            Your signature was sent, but the reply was lost, so it may still go through. Check your balances before
            trying again.
          </Alert>
        )}

        {!done && (
          <>
            <div className="panel-head">
              <h2>Provide liquidity</h2>
              <p className="muted">
                Put XLM, USDC or both into the swap pool. Every swap pays the pool a 0.3% fee, which grows your
                share. Take it out whenever you like.
              </p>
            </div>

            {poolError && <Alert kind="error">{poolError}</Alert>}
            {!pool && !poolError && (
              <div className="inline-busy">
                <Spinner size={16} /> Loading the pool…
              </div>
            )}

            {pool && (
              <div className="review-list">
                <div className="kv">
                  <span>The pool holds</span>
                  <span>
                    {displayAmount(pool.reserves.XLM, 2)} XLM · {displayAmount(pool.reserves.USDC, 2)} USDC
                  </span>
                </div>
                <div className="kv">
                  <span>Worth</span>
                  <strong>{formatUsd(value(pool.reserves))}</strong>
                </div>
                <div className="kv">
                  <span>Market price</span>
                  <span>
                    1 XLM = {formatPrice(pool.prices.XLM)} · 1 USDC = {formatPrice(pool.prices.USDC)}
                  </span>
                </div>
                <div className="kv">
                  <span>Your share</span>
                  <span>
                    {held > 0n && mine
                      ? `${sharePercent(held, pool.totalShares)} · ${formatUsd(value(mine.withdraw))}`
                      : "None yet"}
                  </span>
                </div>
              </div>
            )}

            {pool && (
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  void add();
                }}
              >
                <h3>Add</h3>
                <Field label="XLM" error={inXlm.error} hint={`Available: ${data ? displayAmount(data.balances.XLM) : "…"} XLM`}>
                  <div className="input-with-btn">
                    <span className="input-token">
                      <CoinLogo symbol="XLM" size={20} decorative />
                    </span>
                    <input
                      inputMode="decimal"
                      value={xlm}
                      onChange={(e) => setXlm(e.target.value)}
                      placeholder="0.0"
                      autoComplete="off"
                      aria-label="XLM to add"
                    />
                  </div>
                </Field>
                <Field label="USDC" error={inUsdc.error} hint={`Available: ${data ? displayAmount(data.balances.USDC) : "…"} USDC`}>
                  <div className="input-with-btn">
                    <span className="input-token">
                      <CoinLogo symbol="USDC" size={20} decorative />
                    </span>
                    <input
                      inputMode="decimal"
                      value={usdc}
                      onChange={(e) => setUsdc(e.target.value)}
                      placeholder="0.0"
                      autoComplete="off"
                      aria-label="USDC to add"
                    />
                  </div>
                </Field>
                {depositing && (
                  <p className="muted small">
                    {preview === null && !previewError
                      ? "Working out your share…"
                      : preview !== null
                        ? `Worth ${formatUsd(value({ XLM: inXlm.value, USDC: inUsdc.value }))}. You get ${sharePercent(
                            preview,
                            BigInt(pool.totalShares) + preview,
                          )} of the pool, less the 0.3% fee that goes to the pool.`
                        : null}
                  </p>
                )}
                {previewError && <Alert kind="error">{previewError}</Alert>}
                <Button type="submit" block disabled={!preview || blocked}>
                  <Icon name="shield" size={16} /> Sign &amp; add
                </Button>
              </form>
            )}

            {pool && held > 0n && (
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  void remove();
                }}
              >
                <h3>Take out</h3>
                <div className="segmented" role="radiogroup" aria-label="How much to take out">
                  {[25, 50, 100].map((p) => (
                    <button
                      key={p}
                      type="button"
                      role="radio"
                      aria-checked={percent === p}
                      className={percent === p ? "on" : ""}
                      onClick={() => setPercent(p)}
                    >
                      {p}%
                    </button>
                  ))}
                </div>
                <p className="muted small">
                  You get about {displayAmount(outXlm)} XLM and {displayAmount(outUsdc)} USDC (
                  {formatUsd(value({ XLM: outXlm, USDC: outUsdc }))}), your share of what the pool holds now.
                </p>
                <Button type="submit" variant="ghost" block disabled={outShares <= 0n || blocked}>
                  <Icon name="shield" size={16} /> Sign &amp; take out
                </Button>
              </form>
            )}

            {owner.error && <Alert kind="error">{owner.error}</Alert>}
            <Alert kind="info" title="Good to know">
              The pool trades at the market price from Chainlink's price feed. When the market moves faster than the feed updates,
              traders can buy from the pool a little below the market, and providers carry that. Gasless, like
              everything in your vault.
            </Alert>
          </>
        )}
      </div>
    </Page>
  );
}
