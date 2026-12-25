import { useEffect, useMemo, useState } from "react";
import { fromStroops, pairOf, pairTokens, TOKEN_SYMBOLS, toStroops, type SwapQuoteResponse, type TokenSymbol } from "@kikko/sdk";
import { LowLiquidity } from "../components/LowLiquidity";
import { TokenPick } from "../components/TokenPick";
import { useApp } from "../state";
import { Alert, BackLink, BusyPanel, Button, ExplorerLink, Field, Icon, Page, Spinner } from "../components/ui";
import { relayer } from "../lib/config";
import { displayAmount, errorMessage, normalizeAmount, relativeTime } from "../lib/format";
import { formatPrice, minimumOut, pairsOf, rateText, SLIPPAGE_BPS } from "../lib/swap";
import { Liquidity, PoolTabs } from "./Liquidity";
import { useAccount } from "../lib/useAccount";
import { useMounted } from "../lib/useMounted";
import { useOwnerAction } from "../lib/useOwnerAction";
import { usePool } from "../lib/usePool";

/** A quote older than this is fetched again before signing. */
const QUOTE_FRESH_MS = 20_000;

interface Quote extends SwapQuoteResponse {
  at: number;
}

export function Swap() {
  const { session, info, go, offline, networkMismatch, health } = useApp();
  const address = session!.address;
  const { data, refresh } = useAccount(address);
  const owner = useOwnerAction();
  const [tab, setTab] = useState<"swap" | "pool">("swap");

  const pairs = pairsOf(info);
  const trades = (a: TokenSymbol, b: TokenSymbol) => pairs.some((p) => p === pairOf(a, b));
  const tradable = TOKEN_SYMBOLS.filter((t) => TOKEN_SYMBOLS.some((o) => trades(t, o)));
  const [tokenIn, setTokenIn] = useState<TokenSymbol>("XLM");
  const [tokenOut, setTokenOut] = useState<TokenSymbol>("USDC");
  const [amount, setAmount] = useState("");
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [review, setReview] = useState(false);
  const [done, setDone] = useState<{ hash: string; pending: boolean; paid: string; min: string } | null>(null);
  /** The balances on screen were read after the swap. */
  const [settled, setSettled] = useState(false);
  const mounted = useMounted();
  const pool = usePool(pairOf(tokenIn, tokenOut) ?? pairs[0], done?.hash);

  const balance = data?.balances[tokenIn];

  const parsed = useMemo(() => {
    if (!amount.trim()) return { stroops: null as string | null, error: null as string | null };
    try {
      const stroops = toStroops(normalizeAmount(amount));
      if (BigInt(stroops) <= 0n) return { stroops: null, error: "Amount must be greater than zero" };
      if (balance !== undefined && BigInt(stroops) > BigInt(balance)) {
        return { stroops: null, error: "More than your balance" };
      }
      return { stroops, error: null };
    } catch (e) {
      return { stroops: null, error: errorMessage(e) };
    }
  }, [amount, balance]);

  async function fetchQuote(stroops: string): Promise<Quote> {
    const q = await relayer.swapQuote(tokenIn, tokenOut, stroops);
    return { ...q, at: Date.now() };
  }

  // A fresh quote shortly after the amount or direction stops changing.
  useEffect(() => {
    setQuote(null);
    setQuoteError(null);
    if (!parsed.stroops || offline) return;
    let cancelled = false;
    setQuoting(true);
    const id = window.setTimeout(() => {
      fetchQuote(parsed.stroops!)
        .then((q) => !cancelled && setQuote(q))
        .catch((e) => !cancelled && setQuoteError(errorMessage(e)))
        .finally(() => !cancelled && setQuoting(false));
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
      setQuoting(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parsed.stroops, tokenIn, tokenOut, offline]);

  const min = quote ? minimumOut(quote.amountOut) : null;
  const canReview = !!quote && !!min && !quoting && !offline && !networkMismatch && !owner.busy;

  /** Changes what is paid or received; picking the token on the other side turns the swap around. */
  function choose(paid: TokenSymbol, got: TokenSymbol) {
    if (paid !== tokenIn) setAmount("");
    setTokenIn(paid);
    setTokenOut(got);
    setReview(false);
    owner.reset();
  }

  const flip = () => choose(tokenOut, tokenIn);
  const pay = (t: TokenSymbol) =>
    choose(t, t === tokenOut ? tokenIn : trades(t, tokenOut) ? tokenOut : tradable.find((o) => trades(t, o))!);

  async function confirm() {
    if (!quote || !parsed.stroops) return;
    let q = quote;
    if (Date.now() - q.at > QUOTE_FRESH_MS) {
      try {
        q = await fetchQuote(parsed.stroops);
        setQuote(q);
      } catch (e) {
        setQuoteError(errorMessage(e));
        return;
      }
    }
    const floor = minimumOut(q.amountOut);
    if (!floor) return;
    const res = await owner.run({ type: "swap", account: address, tokenIn, tokenOut, amountIn: parsed.stroops, minOut: floor });
    if (res) {
      setDone({ ...res, paid: parsed.stroops, min: floor });
      setSettled(false);
      void refresh().then(() => mounted.current && setSettled(true));
    }
  }

  function again() {
    setDone(null);
    setReview(false);
    setAmount("");
    owner.reset();
  }

  if (tab === "pool") return <Liquidity onTab={setTab} />;

  if (owner.busy) {
    return (
      <Page>
        <div className="panel stack">
          <BusyPanel
            title="Signing and swapping…"
            detail="Signing with your post-quantum key, then the relayer submits it to Stellar."
          />
        </div>
      </Page>
    );
  }

  return (
    <Page>
      <div className="panel stack">
        {!done && !owner.unsure && <BackLink onClick={() => (review ? setReview(false) : go("home"))} />}

        {owner.unsure && (
          <div className="stack center">
            <h2>We could not confirm your swap</h2>
            <Alert kind="warn">
              Your signature was sent, but the reply was lost, so the swap may still go through. Check your
              balances before trying again.
            </Alert>
            <div className="row row-center">
              <Button onClick={() => go("home")}>Check balances</Button>
            </div>
          </div>
        )}

        {done && info && (
          <div className="stack center">
            <div className="success-mark">
              <Icon name="check" size={28} />
            </div>
            <h2>{done.pending ? "Submitted — waiting for confirmation" : "Swapped"}</h2>
            <p className="muted">
              {displayAmount(done.paid)} {tokenIn} for at least {displayAmount(done.min)} {tokenOut}
            </p>
            {done.pending && (
              <Alert kind="info">
                Your swap was sent and is waiting to be confirmed. Do not send it again; follow it on the
                explorer or in your activity list.
              </Alert>
            )}
            {data && settled && (
              <p className="muted small">
                Now: {displayAmount(data.balances[tokenIn])} {tokenIn} · {displayAmount(data.balances[tokenOut])} {tokenOut}
              </p>
            )}
            <ExplorerLink href={`${info.explorer}/tx/${done.hash}`}>View transaction</ExplorerLink>
            <div className="row row-center">
              <Button variant="ghost" onClick={again}>
                Swap again
              </Button>
              <Button onClick={() => go("home")}>Back to vault</Button>
            </div>
          </div>
        )}

        {!done && !owner.unsure && !review && (
          <>
            <PoolTabs tab="swap" onTab={setTab} />
            <div className="panel-head">
              <h2>Swap</h2>
              <p className="muted">
                Trade XLM, USDC and EURC inside your vault at the market price. Gasless, with one post-quantum signature.
              </p>
            </div>
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault();
                if (canReview) setReview(true);
              }}
            >
              <Field label={`You pay`} error={parsed.error}>
                <div className="input-with-btn">
                  <TokenPick value={tokenIn} options={tradable} onChange={pay} label="Token to pay with" />
                  <input
                    inputMode="decimal"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    placeholder="0.0"
                    autoComplete="off"
                    aria-label={`Amount of ${tokenIn} to pay`}
                  />
                  <button
                    type="button"
                    className="chip-btn"
                    disabled={!balance || balance === "0"}
                    onClick={() => balance && setAmount(fromStroops(balance))}
                  >
                    Max
                  </button>
                </div>
              </Field>
              <span className="field-hint swap-available">
                Available: {balance === undefined ? "…" : `${displayAmount(balance)} ${tokenIn}`}
              </span>

              <div className="swap-flip">
                <button type="button" className="icon-btn" onClick={flip} aria-label={`Swap ${tokenOut} for ${tokenIn} instead`}>
                  <Icon name="swap" size={18} />
                </button>
              </div>

              <div className="swap-out" aria-live="polite">
                <span className="field-label">You get about</span>
                <div className="swap-out-amount">
                  <TokenPick
                    value={tokenOut}
                    options={tradable.filter((t) => trades(t, tokenIn))}
                    onChange={(t) => choose(tokenIn, t)}
                    label="Token to get"
                  />
                  {quoting ? (
                    <Spinner size={16} />
                  ) : quote ? (
                    <strong>{displayAmount(quote.amountOut)}</strong>
                  ) : (
                    <span className="muted">–</span>
                  )}
                </div>
                {quote && <span className="muted small">{rateText(quote)}</span>}
              </div>
              <LowLiquidity pool={pool} tokenIn={tokenIn} />
              {quote && <PriceSource quote={quote} />}

              {quoteError && <Alert kind="error">{quoteError}</Alert>}
              {offline && (
                <Alert kind="warn" title="Swapping is unavailable">
                  The sponsor service cannot be reached right now. Your funds are safe; try again in a moment.
                </Alert>
              )}
              {!offline && health?.payers?.funded === 0 && (
                <Alert kind="info">Sponsored transactions are paused for now. Swapping may fail until they resume.</Alert>
              )}
              {networkMismatch && (
                <Alert kind="error" title="Swapping is turned off">
                  This Kikko service points to a different network than this app.
                </Alert>
              )}
              <Button type="submit" disabled={!canReview} block>
                Review swap
              </Button>
            </form>
          </>
        )}

        {!done && !owner.unsure && review && quote && min && parsed.stroops && (
          <>
            <div className="panel-head">
              <h2>Review and sign</h2>
              <p className="muted">Your signature allows exactly this swap, and only from your vault.</p>
            </div>
            <div className="review-amount">
              <span className="muted">You pay</span>
              <strong>
                {displayAmount(parsed.stroops)} {tokenIn}
              </strong>
            </div>
            <div className="review-list">
              <div className="kv">
                <span>You get about</span>
                <span>
                  {displayAmount(quote.amountOut)} {tokenOut}
                </span>
              </div>
              <div className="kv">
                <span>You get at least</span>
                <strong>
                  {displayAmount(min)} {tokenOut}
                </strong>
              </div>
              <div className="kv">
                <span>Price</span>
                <span>{rateText(quote)}</span>
              </div>
              <div className="kv">
                <span>Market price</span>
                <span>
                  {pairTokens(quote.pair)
                    .map((t, i) => `1 ${t} = ${formatPrice(quote.prices[i])}`)
                    .join(" · ")}
                </span>
              </div>
              <div className="kv">
                <span>Pool fee</span>
                <span>{(quote.feePerMille / 10).toFixed(1)}%</span>
              </div>
              <div className="kv">
                <span>Network fee</span>
                <span className="ok-text">Sponsored · you pay 0 XLM</span>
              </div>
            </div>
            <p className="muted small">
              If the price moves more than {SLIPPAGE_BPS / 100}% before your swap lands, it is refused and
              nothing is swapped.
            </p>
            {quoteError && <Alert kind="error">{quoteError}</Alert>}
            {owner.error && <Alert kind="error">{owner.error}</Alert>}
            <div className="row">
              <Button variant="ghost" onClick={() => setReview(false)}>
                Edit
              </Button>
              <Button onClick={() => void confirm()} disabled={offline || networkMismatch}>
                <Icon name="shield" size={16} /> Sign &amp; swap
              </Button>
            </div>
          </>
        )}
      </div>
    </Page>
  );
}

/** Where the price comes from, and how fresh it is. */
function PriceSource({ quote }: { quote: SwapQuoteResponse }) {
  const each = pairTokens(quote.pair).map(
    (t, i) => `1 ${t} = ${formatPrice(quote.prices[i])} (${relativeTime(new Date(quote.priceUpdated[i] * 1000).toISOString())})`,
  );
  return (
    <p className="muted small price-source">
      <Icon name="spark" size={14} /> Market price from Chainlink's on-chain price feed: {each.join(", ")}. The feed updates
      whenever a price moves 0.5%, and at least once a day.
    </p>
  );
}
