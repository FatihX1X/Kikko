import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { pairTokens, toStroops, type SwapPair, type SwapPoolResponse, type TokenSymbol } from "@kikko/sdk";
import { CoinLogo } from "../components/CoinLogo";
import { LowLiquidity } from "../components/LowLiquidity";
import { useApp } from "../state";
import { Alert, BackLink, BusyPanel, Button, ExplorerLink, Field, Icon, Page, Spinner } from "../components/ui";
import { relayer } from "../lib/config";
import { displayAmount, errorMessage, normalizeAmount } from "../lib/format";
import { formatPrice, formatUsd, pairsOf, percentOf, sharePercent, SLIPPAGE_BPS, usdValue } from "../lib/swap";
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

type Two<T> = [T, T];

/** "12 EURC and 5 USDC", leaving out nothings. */
const amounts = (tokens: Two<TokenSymbol>, values: Two<bigint>) =>
  tokens.flatMap((t, i) => (values[i] > 0n ? [`${displayAmount(values[i])} ${t}`] : [])).join(" and ");

/** Anyone can add one or both of a pair's tokens to its swap pool and earn the fees. */
export function Liquidity({ onTab }: { onTab: (t: Tab) => void }) {
  const { session, info, go, offline, networkMismatch } = useApp();
  const address = session!.address;
  const { data, refresh } = useAccount(address);
  const owner = useOwnerAction();
  const mounted = useMounted();

  const pairs = pairsOf(info);
  const [pair, setPair] = useState<SwapPair>(pairs[0]);
  const tokens = pairTokens(pair);
  const [loaded, setPool] = useState<SwapPoolResponse | null>(null);
  // Never show one pool's numbers under another's name while the next one loads.
  const pool = loaded?.pair === pair ? loaded : null;
  const [poolError, setPoolError] = useState<string | null>(null);
  const [text, setText] = useState<Two<string>>(["", ""]);
  const [preview, setPreview] = useState<bigint | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [percent, setPercent] = useState(100);
  const [done, setDone] = useState<{ hash: string; what: string } | null>(null);

  const wanted = useRef(pair);
  wanted.current = pair;
  const load = useCallback(async () => {
    try {
      const p = await relayer.swapPool(pair, address);
      if (mounted.current && wanted.current === pair) {
        setPool(p);
        setPoolError(null);
      }
    } catch (e) {
      if (mounted.current && wanted.current === pair) setPoolError(errorMessage(e));
    }
  }, [address, mounted, pair]);

  useEffect(() => {
    void load();
  }, [load]);

  const [inA, inB] = useMemo(
    () => pairTokens(pair).map((t, i) => parseOptional(text[i], data?.balances[t], t)),
    [text, data, pair],
  );
  const adding: Two<bigint> = [inA.value, inB.value];
  const depositing = !inA.error && !inB.error && (inA.value > 0n || inB.value > 0n);

  function choose(p: SwapPair) {
    setPair(p);
    setText(["", ""]);
    setPercent(100);
    setPoolError(null);
    owner.reset();
  }

  // Shares for the amounts entered, shortly after they stop changing.
  useEffect(() => {
    setPreview(null);
    setPreviewError(null);
    if (!depositing || offline) return;
    let cancelled = false;
    const id = window.setTimeout(() => {
      relayer
        .depositQuote(pair, inA.value.toString(), inB.value.toString())
        .then((q) => !cancelled && setPreview(BigInt(q.shares)))
        .catch((e) => !cancelled && setPreviewError(errorMessage(e)));
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
  }, [depositing, pair, inA.value, inB.value, offline]);

  const value = (v: Two<string | bigint>) => (pool ? usdValue(v[0], pool.prices[0]) + usdValue(v[1], pool.prices[1]) : 0n);

  const mine = pool?.account;
  const held = mine ? BigInt(mine.shares) : 0n;
  const outShares = percentOf(held, percent);
  const out: Two<bigint> = mine ? [percentOf(mine.withdraw[0], percent), percentOf(mine.withdraw[1], percent)] : [0n, 0n];
  const blocked = offline || networkMismatch || owner.busy;

  async function add() {
    if (!preview || blocked) return;
    const res = await owner.run({
      type: "addLiquidity",
      account: address,
      pair,
      amountA: inA.value.toString(),
      amountB: inB.value.toString(),
      minShares: floor(preview).toString(),
    });
    if (res && mounted.current) {
      setDone({ hash: res.hash, what: `Added ${amounts(tokens, adding)} to the ${pair} pool` });
      setText(["", ""]);
      void refresh();
      void load();
    }
  }

  async function remove() {
    if (outShares <= 0n || blocked) return;
    const res = await owner.run({
      type: "removeLiquidity",
      account: address,
      pair,
      shares: outShares.toString(),
      minA: floor(out[0]).toString(),
      minB: floor(out[1]).toString(),
    });
    if (res && mounted.current) {
      setDone({
        hash: res.hash,
        what: `Took about ${amounts(tokens, out)} out of the ${pair} pool`,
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
                Put one or both of a pair's tokens into its swap pool. Every swap pays the pool a 0.3% fee, which grows
                your share. Take it out whenever you like.
              </p>
            </div>

            {pairs.length > 1 && (
              <div className="segmented" role="radiogroup" aria-label="Pool">
                {pairs.map((p) => (
                  <button key={p} type="button" role="radio" aria-checked={pair === p} className={pair === p ? "on" : ""} onClick={() => choose(p)}>
                    {p}
                  </button>
                ))}
              </div>
            )}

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
                    {tokens.map((t, i) => `${displayAmount(pool.reserves[i], 2)} ${t}`).join(" · ")}
                  </span>
                </div>
                <div className="kv">
                  <span>Worth</span>
                  <span>
                    <LowLiquidity pool={pool} /> <strong>{formatUsd(value(pool.reserves))}</strong>
                  </span>
                </div>
                <div className="kv">
                  <span>Market price</span>
                  <span>
                    {tokens.map((t, i) => `1 ${t} = ${formatPrice(pool.prices[i])}`).join(" · ")}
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
                {tokens.map((t, i) => (
                  <Field
                    key={t}
                    label={t}
                    error={[inA, inB][i].error}
                    hint={`Available: ${data ? displayAmount(data.balances[t] ?? "0") : "…"} ${t}`}
                  >
                    <div className="input-with-btn">
                      <span className="input-token">
                        <CoinLogo symbol={t} size={20} decorative />
                      </span>
                      <input
                        inputMode="decimal"
                        value={text[i]}
                        onChange={(e) => {
                          const v = e.target.value;
                          setText(([a, b]) => (i === 0 ? [v, b] : [a, v]));
                        }}
                        placeholder="0.0"
                        autoComplete="off"
                        aria-label={`${t} to add`}
                      />
                    </div>
                  </Field>
                ))}
                {depositing && (
                  <p className="muted small">
                    {preview === null && !previewError
                      ? "Working out your share…"
                      : preview !== null
                        ? `Worth ${formatUsd(value(adding))}. You get ${sharePercent(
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
                  You get about {amounts(tokens, out)} ({formatUsd(value(out))}), your share of what the pool holds now.
                </p>
                <Button type="submit" variant="ghost" block disabled={outShares <= 0n || blocked}>
                  <Icon name="shield" size={16} /> Sign &amp; take out
                </Button>
              </form>
            )}

            {owner.error && <Alert kind="error">{owner.error}</Alert>}
            <Alert kind="info" title="Good to know">
              The pools trade at the market price from Chainlink's price feed. When the market moves faster than the feed updates,
              traders can buy from a pool a little below the market, and providers carry that. Gasless, like
              everything in your vault.
            </Alert>
          </>
        )}
      </div>
    </Page>
  );
}
