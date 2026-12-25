import { useCallback, useEffect, useMemo, useState } from "react";
import { StrKey } from "@stellar/stellar-sdk";
import { fromStroops, pairOf, pairTokens, toStroops, type Action, type PlansResponse, type SwapPair, type TokenSymbol } from "@kikko/sdk";
import { useApp } from "../state";
import { Alert, BackLink, BusyPanel, Button, ExplorerLink, Field, Icon, Page, Spinner } from "../components/ui";
import { CoinLogo } from "../components/CoinLogo";
import { LowLiquidity } from "../components/LowLiquidity";
import { RecipientField } from "../components/RecipientField";
import { offeredVaultCode } from "../lib/chainRead";
import { relayer } from "../lib/config";
import { everyText } from "../lib/describe";
import { displayAmount, errorMessage, normalizeAmount, shortAddress } from "../lib/format";
import { useContacts } from "../lib/contacts";
import { ORDER_LIFETIMES, REPEAT_CHOICES, minOutFor, parsePrice, priceOf, untilText, type OrderSide } from "../lib/plans";
import { pairsOf } from "../lib/swap";
import { tokensOf } from "../lib/tokens";
import { useAccount } from "../lib/useAccount";
import { useMounted } from "../lib/useMounted";
import { useOwnerAction } from "../lib/useOwnerAction";
import { usePool } from "../lib/usePool";

const priceFmt = (n: number) => (n > 0 ? n.toFixed(n < 1 ? 4 : 3) : "–");

/** Repeating payments and price orders that the vault carries out by itself. */
export function Plans() {
  const { session, info, go, offline } = useApp();
  const address = session!.address;
  const owner = useOwnerAction();
  const mounted = useMounted();
  const contacts = useContacts();
  const [plans, setPlans] = useState<PlansResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; hash?: string } | null>(null);
  const [openBusy, setOpenBusy] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [adding, setAdding] = useState<"pay" | "order" | null>(null);
  const [, setTick] = useState(0);

  const load = useCallback(async () => {
    try {
      const p = await relayer.plans(address);
      if (mounted.current) {
        setPlans(p);
        setLoadError(null);
      }
    } catch (e) {
      if (mounted.current) setLoadError(errorMessage(e));
    }
  }, [address, mounted]);

  useEffect(() => {
    // Shows the list at once, and nudges the service to carry out anything that is due;
    // that can take a while, so the list is read again only once something was done.
    void load();
    relayer
      .runKeeper()
      .then(({ ran }) => {
        if (ran > 0 && mounted.current) void load();
      })
      .catch(() => undefined);
    const id = window.setInterval(() => setTick((t) => t + 1), 30_000);
    return () => window.clearInterval(id);
  }, [load]);

  const [loadedAt, setLoadedAt] = useState(Date.now());
  useEffect(() => setLoadedAt(Date.now()), [plans]);
  const now = plans ? plans.now + Math.floor((Date.now() - loadedAt) / 1000) : 0;

  async function sign(action: Action | (() => Promise<Action>), done: string) {
    setNotice(null);
    const res = await owner.run(action);
    if (res && mounted.current) {
      setNotice({ text: done, hash: res.hash });
      setAdding(null);
      setPlans(null); // the list from before this change
      await load();
    }
  }

  async function runOpen(call: Parameters<typeof relayer.runOpen>[0], done: string) {
    setOpenBusy(true);
    setOpenError(null);
    setNotice(null);
    try {
      const res = await relayer.runOpen(call);
      if (mounted.current) setNotice({ text: done, hash: res.hash });
      await load();
    } catch (e) {
      if (mounted.current) setOpenError(errorMessage(e));
    } finally {
      if (mounted.current) setOpenBusy(false);
    }
  }

  if (owner.busy || openBusy) {
    return (
      <Page>
        <div className="panel stack">
          <BusyPanel title="Signing and sending…" detail="Signing with your post-quantum key, then the relayer submits it to Stellar." />
        </div>
      </Page>
    );
  }

  const blocked = offline;
  const pairs = pairsOf(info);

  return (
    <Page>
      <div className="stack">
        <div className="panel stack">
          <BackLink onClick={() => go("home")} />
          <div className="panel-head">
            <h2>Plans</h2>
            <p className="muted">
              Tell your vault what to do later and it does it by itself: pay someone on a schedule, or swap once the
              price is right. You sign once; every payment still stays inside your daily limit.
            </p>
          </div>
          {notice && info && (
            <Alert kind="success" title="Done">
              {notice.text} {notice.hash && <ExplorerLink href={`${info.explorer}/tx/${notice.hash}`}>View transaction</ExplorerLink>}
            </Alert>
          )}
          {owner.error && <Alert kind="error">{owner.error}</Alert>}
          {openError && <Alert kind="error">{openError}</Alert>}
          {owner.unsure && <Alert kind="warn">Your signature was sent, but the reply was lost. It may still go through; this page updates once it does.</Alert>}
          {loadError && <Alert kind="error">{loadError}</Alert>}
          {!plans && !loadError && (
            <div className="inline-busy">
              <Spinner size={16} /> Loading your plans…
            </div>
          )}
        </div>

        {plans && !plans.supported && (
          <section className="panel stack">
            <div className="panel-head">
              <h3>Update your vault first</h3>
              <p className="muted">
                Your vault runs code from before plans existed. Updating keeps your address, funds and settings, and
                needs only your signature.
              </p>
            </div>
            <div>
              <Button disabled={blocked} onClick={() => void sign(async () => ({ type: "upgradeVault", account: address, wasmHash: await offeredVaultCode(info!) }), "Your vault runs the newest code.")}>
                <Icon name="refresh" size={16} /> Update my vault
              </Button>
            </div>
          </section>
        )}

        {plans?.supported && (
          <section className="panel stack">
            <div className="panel-head">
              <h3>Repeating payments</h3>
              <p className="muted">Send the same amount to someone on a schedule, like rent or pocket money.</p>
            </div>
            {plans.recurring.length === 0 && adding !== "pay" && <p className="muted small">No repeating payments yet.</p>}
            {plans.recurring.length > 0 && (
              <ul className="plain-list">
                {plans.recurring.map((r) => {
                  const due = r.nextAt <= now;
                  return (
                    <li key={r.id} className="scheduled-item">
                      <div>
                        <strong>
                          {displayAmount(r.amount)} {r.token ?? shortAddress(r.tokenContract)}
                        </strong>{" "}
                        to {contacts.nameOf(r.to) ?? shortAddress(r.to, 6, 6)}
                        <div className="muted small">
                          {everyText(r.interval)} · next {untilText(r.nextAt, now)}
                          {r.remaining > 0 ? ` · ${r.remaining} left` : " · until you stop it"}
                        </div>
                      </div>
                      <div className="row">
                        <Button variant="ghost" disabled={blocked} onClick={() => void sign({ type: "cancelRecurring", account: address, id: r.id }, "The repeating payment was stopped.")}>
                          Stop
                        </Button>
                        {due && (
                          <Button disabled={blocked} onClick={() => void runOpen({ fn: "pay_recurring", vault: address, id: r.id }, "The payment went out.")}>
                            Pay now
                          </Button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            {adding === "pay" ? (
              <RecurringForm address={address} disabled={blocked} onCancel={() => setAdding(null)} onSubmit={(a) => void sign(a, "Your repeating payment is set up.")} />
            ) : (
              <div>
                <Button variant="ghost" disabled={blocked || plans.recurring.length >= 10} onClick={() => setAdding("pay")}>
                  <Icon name="clock" size={16} /> New repeating payment
                </Button>
              </div>
            )}
          </section>
        )}

        {plans?.supported && pairs.length > 0 && (
          <section className="panel stack">
            <div className="panel-head">
              <h3>Price orders</h3>
              <p className="muted">Swap XLM, USDC or EURC only once the pool gives you the price you want.</p>
            </div>
            {plans.orders.length === 0 && adding !== "order" && <p className="muted small">No open price orders.</p>}
            {plans.orders.length > 0 && (
              <ul className="plain-list">
                {plans.orders.map((o) => {
                  // Prices are always the pair's first token in the second. An order at a pool that is not ours has no pair.
                  const pair = o.tokenIn && o.tokenOut && pairOf(o.tokenIn, o.tokenOut);
                  const [base, quoted] = pair ? pairTokens(pair) : [];
                  const side: OrderSide = o.tokenIn === base ? "sell" : "buy";
                  const want = priceOf(side, BigInt(o.amountIn), BigInt(o.minOut));
                  const nowPrice = o.quote ? priceOf(side, BigInt(o.amountIn), BigInt(o.quote)) : 0;
                  const ready = !!o.quote && BigInt(o.quote) >= BigInt(o.minOut);
                  return (
                    <li key={o.id} className="scheduled-item">
                      <div>
                        <strong>
                          {side === "sell" ? "Sell" : "Spend"} {displayAmount(o.amountIn)} {o.tokenIn ?? ""}
                        </strong>{" "}
                        for at least {displayAmount(o.minOut)} {o.tokenOut ?? ""}
                        <div className="muted small">
                          {pair && `Wants ${priceFmt(want)} ${quoted} per ${base} · now ${priceFmt(nowPrice)} · `}ends {untilText(o.expiresAt, now)}
                        </div>
                      </div>
                      <div className="row">
                        <Button variant="ghost" disabled={blocked} onClick={() => void sign({ type: "cancelOrder", account: address, id: o.id }, "The price order was cancelled.")}>
                          Cancel
                        </Button>
                        {ready && (
                          <Button disabled={blocked} onClick={() => void runOpen({ fn: "fill_order", vault: address, id: o.id }, "The order was filled.")}>
                            Swap now
                          </Button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            {adding === "order" ? (
              <OrderForm address={address} pairs={pairs} disabled={blocked} onCancel={() => setAdding(null)} onSubmit={(a) => void sign(a, "Your price order is placed.")} />
            ) : (
              <div>
                <Button variant="ghost" disabled={blocked || plans.orders.length >= 10} onClick={() => setAdding("order")}>
                  <Icon name="swap" size={16} /> New price order
                </Button>
              </div>
            )}
          </section>
        )}

        {plans?.supported && (
          <p className="muted small center">
            Kikko checks plans every minute and whenever you open this page. Anyone may carry out a plan that is due, so it
            still runs if Kikko is slow; it can only ever do exactly what you signed.
          </p>
        )}
      </div>
    </Page>
  );
}

/* ------------------------------------------------------------------ */

function RecurringForm({
  address,
  disabled,
  onCancel,
  onSubmit,
}: {
  address: string;
  disabled: boolean;
  onCancel: () => void;
  onSubmit: (a: Action) => void;
}) {
  const { info } = useApp();
  const { data } = useAccount(address);
  const [token, setToken] = useState<TokenSymbol>("USDC");
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [interval, setIntervalSec] = useState(30 * 86_400);
  const [start, setStart] = useState("");
  const [count, setCount] = useState("0");

  const toError = useMemo(() => {
    const v = to.trim();
    if (!v) return null;
    if (!StrKey.isValidEd25519PublicKey(v) && !StrKey.isValidContract(v)) return "Enter a valid Stellar address (starts with G or C)";
    if (v === address) return "You cannot pay your own vault";
    return null;
  }, [to, address]);

  const parsed = useMemo(() => {
    if (!amount.trim()) return { stroops: null as string | null, error: null as string | null };
    try {
      const s = toStroops(normalizeAmount(amount));
      if (BigInt(s) <= 0n) return { stroops: null, error: "Amount must be greater than zero" };
      return { stroops: s, error: null };
    } catch (e) {
      return { stroops: null, error: errorMessage(e) };
    }
  }, [amount]);

  const times = Number(count);
  const countError = !Number.isInteger(times) || times < 0 || times > 1000 ? "Enter a whole number from 0 to 1000" : null;
  const firstAt = start ? Math.floor(new Date(start).getTime() / 1000) : 0;
  const balance = data?.balances[token];
  const valid = !!to.trim() && !toError && !!parsed.stroops && !countError && !(start && !Number.isFinite(firstAt));

  return (
    <form
      className="stack plan-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid || !parsed.stroops) return;
        onSubmit({ type: "addRecurring", account: address, token, to: to.trim(), amount: parsed.stroops, interval, firstAt, count: times });
      }}
    >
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
      <RecipientField value={to} onChange={setTo} error={toError} exclude={address} label="Pay to" />
      <Field label="Amount each time" error={parsed.error}>
        <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.0" autoComplete="off" />
      </Field>
      <div className="grid-2">
        <Field label="How often">
          <select value={interval} onChange={(e) => setIntervalSec(Number(e.target.value))}>
            {REPEAT_CHOICES.map((c) => (
              <option key={c.seconds} value={c.seconds}>
                {c.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="How many times" error={countError} hint="0 means until you stop it">
          <input inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value)} autoComplete="off" />
        </Field>
      </div>
      <Field label="First payment" hint="Leave empty to pay the first one now">
        <input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} />
      </Field>
      <div className="row">
        <Button variant="ghost" type="button" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={!valid || disabled}>
          <Icon name="shield" size={16} /> Sign &amp; set up
        </Button>
      </div>
    </form>
  );
}

function OrderForm({
  address,
  pairs,
  disabled,
  onCancel,
  onSubmit,
}: {
  address: string;
  pairs: SwapPair[];
  disabled: boolean;
  onCancel: () => void;
  onSubmit: (a: Action) => void;
}) {
  const { data } = useAccount(address);
  const [pair, setPair] = useState<SwapPair>(pairs[0]);
  const [side, setSide] = useState<OrderSide>("sell");
  const [base, quoted] = pairTokens(pair);
  const [tokenIn, tokenOut] = side === "sell" ? [base, quoted] : [quoted, base];
  const [amount, setAmount] = useState("");
  const [price, setPrice] = useState("");
  const [life, setLife] = useState(7 * 86_400);
  const [market, setMarket] = useState<number | null>(null);

  useEffect(() => {
    let off = false;
    setMarket(null);
    relayer
      .swapQuote(base, quoted, "10000000")
      .then((q) => !off && setMarket(priceOf("sell", BigInt(q.amountIn), BigInt(q.amountOut))))
      .catch(() => undefined);
    return () => {
      off = true;
    };
  }, [base, quoted]);

  const pool = usePool(pair);
  const balance = data?.balances[tokenIn];
  const calc = useMemo(() => {
    try {
      if (!amount.trim() || !price.trim()) return { amountIn: null, minOut: null, error: null as string | null };
      const amountIn = BigInt(toStroops(normalizeAmount(amount)));
      if (amountIn <= 0n) return { amountIn: null, minOut: null, error: "Amount must be greater than zero" };
      if (balance !== undefined && amountIn > BigInt(balance)) return { amountIn: null, minOut: null, error: "More than your balance" };
      const minOut = minOutFor(side, amountIn, parsePrice(price));
      return { amountIn, minOut, error: null };
    } catch (e) {
      return { amountIn: null, minOut: null, error: errorMessage(e) };
    }
  }, [amount, price, side, balance]);

  return (
    <form
      className="stack plan-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!calc.amountIn || !calc.minOut) return;
        onSubmit({
          type: "placeOrder",
          account: address,
          tokenIn,
          tokenOut,
          amountIn: calc.amountIn.toString(),
          minOut: calc.minOut.toString(),
          expiresAt: Math.floor(Date.now() / 1000) + life,
        });
      }}
    >
      {pairs.length > 1 && (
        <div className="field">
          <span className="field-label">Pair</span>
          <div className="segmented" role="radiogroup" aria-label="Pair">
            {pairs.map((p) => (
              <button
                key={p}
                type="button"
                role="radio"
                aria-checked={pair === p}
                className={pair === p ? "on" : ""}
                onClick={() => {
                  setPair(p);
                  setAmount("");
                  setPrice("");
                }}
              >
                {p}
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="field">
        <span className="field-label">I want to</span>
        <div className="segmented" role="radiogroup" aria-label="Direction">
          {(["sell", "buy"] as OrderSide[]).map((s) => (
            <button key={s} type="button" role="radio" aria-checked={side === s} className={side === s ? "on" : ""} onClick={() => setSide(s)}>
              {s === "sell" ? `Sell ${base}` : `Buy ${base}`}
            </button>
          ))}
        </div>
        <span className="field-hint">
          Pool price now: {market === null ? "…" : `${priceFmt(market)} ${quoted} per ${base}`} · In your vault:{" "}
          {balance === undefined ? "…" : `${displayAmount(balance)} ${tokenIn}`}
        </span>
        <LowLiquidity pool={pool} tokenIn={tokenIn} />
      </div>
      <div className="grid-2">
        <Field label={`Amount of ${tokenIn} to spend`}>
          <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.0" autoComplete="off" />
        </Field>
        <Field label={side === "sell" ? `Sell when 1 ${base} is at least (${quoted})` : `Buy when 1 ${base} is at most (${quoted})`}>
          <input
            inputMode="decimal"
            value={price}
            onChange={(e) => setPrice(e.target.value)}
            placeholder={market ? priceFmt(market) : "0.0"}
            autoComplete="off"
          />
        </Field>
      </div>
      <Field label="Keep the order open for">
        <select value={life} onChange={(e) => setLife(Number(e.target.value))}>
          {ORDER_LIFETIMES.map((c) => (
            <option key={c.seconds} value={c.seconds}>
              {c.label}
            </option>
          ))}
        </select>
      </Field>
      {calc.error && <Alert kind="error">{calc.error}</Alert>}
      {calc.minOut !== null && (
        <p className="muted small">
          You get at least {fromStroops(calc.minOut.toString())} {tokenOut}, paid for after the pool fee. Until then the{" "}
          {tokenIn} stays in your vault.
        </p>
      )}
      <div className="row">
        <Button variant="ghost" type="button" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={!calc.minOut || disabled}>
          <Icon name="shield" size={16} /> Sign &amp; place
        </Button>
      </div>
    </form>
  );
}
