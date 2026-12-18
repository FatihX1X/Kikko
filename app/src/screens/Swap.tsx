import { useEffect, useMemo, useState } from "react";
import { fromStroops, toStroops, type SwapQuoteResponse, type TokenSymbol } from "@kikko/sdk";
import { CoinLogo } from "../components/CoinLogo";
import { useApp } from "../state";
import { Alert, BackLink, BusyPanel, Button, ExplorerLink, Field, Icon, Page, Spinner } from "../components/ui";
import { relayer } from "../lib/config";
import { displayAmount, errorMessage, normalizeAmount, relativeTime } from "../lib/format";
import { formatPrice, minimumOut, rateText, SLIPPAGE_BPS } from "../lib/swap";
import { Liquidity, PoolTabs } from "./Liquidity";
import { useAccount } from "../lib/useAccount";
import { useOwnerAction } from "../lib/useOwnerAction";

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

  const [tokenIn, setTokenIn] = useState<TokenSymbol>("XLM");
  const tokenOut: TokenSymbol = tokenIn === "XLM" ? "USDC" : "XLM";
  const [amount, setAmount] = useState("");
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [review, setReview] = useState(false);
  const [done, setDone] = useState<{ hash: string; pending: boolean; paid: string; min: string } | null>(null);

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

  async function fetchQuote(stroops: string, token: TokenSymbol): Promise<Quote> {
    const q = await relayer.swapQuote(token, stroops);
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
      fetchQuote(parsed.stroops!, tokenIn)
        .then((q) => !cancelled && setQuote(q))
        .catch((e) => !cancelled && setQuoteError(errorMessage(e)))
        .finally(() => !cancelled && setQuoting(false));
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
      setQuoting(false);
    };
  }, [parsed.stroops, tokenIn, offline]);

  const min = quote ? minimumOut(quote.amountOut) : null;
  const canReview = !!quote && !!min && !quoting && !offline && !networkMismatch && !owner.busy;

  function flip() {
    setTokenIn(tokenOut);
    setAmount("");
    setReview(false);
    owner.reset();
  }

  async function confirm() {
    if (!quote || !parsed.stroops) return;
    let q = quote;
    if (Date.now() - q.at > QUOTE_FRESH_MS) {
      try {
        q = await fetchQuote(parsed.stroops, tokenIn);
        setQuote(q);
      } catch (e) {
        setQuoteError(errorMessage(e));
        return;
      }
    }
    const floor = minimumOut(q.amountOut);
    if (!floor) return;
    const res = await owner.run({ type: "swap", account: address, tokenIn, amountIn: parsed.stroops, minOut: floor });
    if (res) {
      setDone({ ...res, paid: parsed.stroops, min: floor });
      void refresh();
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
            {data && (
              <p className="muted small">
                Now: {displayAmount(data.balances.XLM)} XLM · {displayAmount(data.balances.USDC)} USDC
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
                Trade XLM and USDC inside your vault at the market price. Gasless, with one post-quantum signature.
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
                  <span className="input-token">
                    <CoinLogo symbol={tokenIn} size={20} decorative /> {tokenIn}
                  </span>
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
                <button type="button" className="icon-btn" onClick={flip} aria-label={`Pay with ${tokenOut} instead`}>
                  <Icon name="swap" size={18} />
                </button>
              </div>

              <div className="swap-out" aria-live="polite">
                <span className="field-label">You get about</span>
                <div className="swap-out-amount">
                  <CoinLogo symbol={tokenOut} size={22} decorative />
                  {quoting ? (
                    <Spinner size={16} />
                  ) : quote ? (
                    <strong>
                      {displayAmount(quote.amountOut)} {tokenOut}
                    </strong>
                  ) : (
                    <span className="muted">– {tokenOut}</span>
                  )}
                </div>
                {quote && <span className="muted small">{rateText(quote)}</span>}
              </div>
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
                  1 XLM = {formatPrice(quote.prices.XLM)} · 1 USDC = {formatPrice(quote.prices.USDC)}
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
  const updated = relativeTime(new Date(quote.priceUpdated.XLM * 1000).toISOString());
  return (
    <p className="muted small price-source">
      <Icon name="spark" size={14} /> Market price from Chainlink's on-chain price feed: 1 XLM = {formatPrice(quote.prices.XLM)},
      1 USDC = {formatPrice(quote.prices.USDC)}. The XLM price was updated {updated}; the feed updates whenever a
      price moves 0.5%, and at least once a day.
    </p>
  );
}
