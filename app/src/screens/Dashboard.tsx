import { keyHash, pairTokens, toHex, TOKEN_SYMBOLS, type ActivityItem, type PoolShare, type RelayerInfo, type SecurityResponse, type TokenSymbol } from "@kikko/sdk";
import { useContacts } from "../lib/contacts";
import { CoinLogo } from "../components/CoinLogo";
import { useEffect, useMemo, useRef, useState } from "react";
import { useApp, type Screen } from "../state";
import {
  Alert,
  AddressChip,
  Button,
  CopyButton,
  ExplorerLink,
  Icon,
  Page,
  Skeleton,
  type IconName,
} from "../components/ui";
import { relayer } from "../lib/config";
import { LegacyFunds } from "../components/LegacyFunds";
import { readEarn } from "../lib/earn";
import { pairsOf, poolMove, poolsOf } from "../lib/swap";
import { displayAmount, errorMessage, relativeTime, shortAddress } from "../lib/format";
import { useMounted } from "../lib/useMounted";
import { useAccount } from "../lib/useAccount";
import { useQr } from "./Receive";

function Action({ icon, label, to, disabled }: { icon: IconName; label: string; to: Screen; disabled?: boolean }) {
  const { go } = useApp();
  return (
    <button type="button" className="tile" onClick={() => go(to)} disabled={disabled} title={disabled ? "Unavailable right now" : undefined}>
      <span className="tile-icon">
        <Icon name={icon} size={20} />
      </span>
      <span className="tile-label">{label}</span>
    </button>
  );
}

function activityText(a: ActivityItem, all: ActivityItem[], pools: readonly string[], nameOf?: (a: string) => string | null): string {
  let amount = "";
  try {
    if (a.amount !== null && a.token) amount = `${displayAmount(a.amount)} ${a.token}`;
  } catch {
    amount = a.token ?? "";
  }
  const other = a.counterparty ? (nameOf?.(a.counterparty) ?? shortAddress(a.counterparty, 6, 4)) : "";
  // Transfers with a swap pool are swaps or liquidity moves, told apart by the other legs.
  switch (poolMove(a, all, pools)) {
    case "swap":
      return a.kind === "out" ? `Swapped ${amount}`.trim() : `Got ${amount} from a swap`.trim();
    case "add":
      return `Added ${amount} to a swap pool`.trim();
    case "remove":
      return `Took ${amount} out of a swap pool`.trim();
  }
  switch (a.kind) {
    case "in":
      return `Received ${amount}${other ? ` from ${other}` : ""}`.trim();
    case "out":
      return `Sent ${amount}${other ? ` to ${other}` : ""}`.trim();
    case "rotate":
      return "Key rotated";
    case "created":
      return "Vault created";
    case "agent_added":
      return "Agent key added";
    case "agent_revoked":
      return "Agent key removed";
    case "signed":
      return "Document signed";
    case "unsigned":
      return "Signature withdrawn";
    case "treasury":
      return "Treasury updated";
    case "security":
      return "Security settings changed";
    case "recovered":
      return "Vault recovered by trusted people";
    case "plan":
      return "Plans updated";
    default:
      return "Activity";
  }
}

function activityIcon(kind: string): IconName {
  switch (kind) {
    case "in":
      return "receive";
    case "out":
      return "send";
    case "rotate":
      return "refresh";
    case "agent_added":
    case "agent_revoked":
      return "key";
    case "signed":
    case "unsigned":
      return "doc";
    case "treasury":
      return "users";
    case "security":
    case "recovered":
      return "shield";
    case "plan":
      return "refresh";
    default:
      return "shield";
  }
}

function ActivityList({ items, info }: { items: ActivityItem[]; info: RelayerInfo }) {
  const contacts = useContacts();
  const shown = items.filter((a) => a && typeof a.hash === "string").slice(0, 20);
  if (shown.length === 0) {
    return (
      <div className="empty">
        <span className="empty-icon">
          <Icon name="wallet" size={22} />
        </span>
        <p className="muted">No activity yet. Receive or send funds and it will show up here.</p>
      </div>
    );
  }
  return (
    <ul className="activity">
      {shown.map((a, i) => (
        <li
          key={a.id || `${a.hash}-${a.kind}`}
          className={`activity-item activity-${a.kind}`}
          style={{ animationDelay: `${Math.min(i, 10) * 35}ms` }}
        >
          <span className="activity-icon">
            <Icon name={activityIcon(a.kind)} size={15} />
          </span>
          <div className="activity-main">
            <span className="activity-text" title={a.counterparty ?? undefined}>{activityText(a, items, poolsOf(info), contacts.nameOf)}</span>
            <span className="muted small">{relativeTime(a.time)}</span>
          </div>
          <ExplorerLink href={`${info.explorer}/tx/${a.hash}`}>View</ExplorerLink>
        </li>
      ))}
    </ul>
  );
}

/** A quick way to get paid: the vault's address as a QR code, beside the actions. */
function ReceiveCard({ address }: { address: string }) {
  const { go } = useApp();
  const qr = useQr(address, 220);
  return (
    <section className="panel receive-card" aria-label="Receive">
      <div className="receive-qr">{qr ? <img src={qr} width={104} height={104} alt="QR code of your vault address" /> : <Skeleton width={104} height={104} />}</div>
      <div className="receive-body">
        <strong>Get paid</strong>
        <span className="muted small">Scan to send XLM, USDC or EURC to this vault.</span>
        <div className="receive-actions">
          <CopyButton text={address} label="Copy address" />
          <button type="button" className="text-btn" onClick={() => go("receive")}>
            Request an amount
          </button>
        </div>
      </div>
    </section>
  );
}

function ActivitySkeleton() {
  return (
    <ul className="activity" aria-hidden="true">
      {[0, 1, 2, 3].map((i) => (
        <li key={i} className="activity-item">
          <Skeleton width={30} height={30} />
          <div className="activity-main">
            <Skeleton width="60%" height={13} />
            <Skeleton width="25%" height={11} />
          </div>
        </li>
      ))}
    </ul>
  );
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usdPrice = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 4, maximumFractionDigits: 4 });

/** Stroops to a plain number, for showing a value (never for sending). */
function units(stroops: string | undefined): number {
  if (!stroops) return 0;
  const n = Number(stroops) / 1e7;
  return Number.isFinite(n) ? n : 0;
}

/** USD prices per token, from the Chainlink feed. */
type Prices = Partial<Record<TokenSymbol, number>>;

/**
 * Market USD prices from the Chainlink price feed (the same prices the swap
 * pools trade at). Never from the pools' reserves: those shift with every
 * swap and would make a big swap look like a gain. Null until known.
 */
function usePrices(): Prices | null {
  const [prices, setPrices] = useState<Prices | null>(null);
  useEffect(() => {
    let cancelled = false;
    const toUsd = (raw: Partial<Record<string, string>>): Prices => {
      const out: Prices = {};
      for (const [k, v] of Object.entries(raw)) {
        const n = v ? Number(BigInt(v) / 10n ** 10n) / 1e8 : 0;
        if (n > 0) out[k as TokenSymbol] = n;
      }
      return out;
    };
    const load = async () => {
      const p = toUsd((await relayer.prices()).prices);
      return Object.keys(p).length > 0 ? p : null;
    };
    load()
      .then((p) => !cancelled && setPrices(p))
      .catch(() => {
        /* no price: values are simply not shown */
      });
    const timer = setInterval(() => {
      load()
        .then((p) => !cancelled && p && setPrices(p))
        .catch(() => undefined);
    }, 60_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);
  return prices;
}

/** Counts smoothly from the last shown value to the new one. */
function useCountUp(target: number | null, ms = 700): number | null {
  const [shown, setShown] = useState<number | null>(target);
  const from = useRef(0);
  useEffect(() => {
    if (target === null) {
      setShown(null);
      return;
    }
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const start = performance.now();
    const a = from.current;
    let raf = 0;
    const step = (t: number) => {
      const k = reduce ? 1 : Math.min(1, (t - start) / ms);
      const eased = 1 - Math.pow(1 - k, 3);
      const v = a + (target - a) * eased;
      setShown(v);
      from.current = v;
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return shown;
}

function TokenRow({
  symbol,
  name,
  amount,
  price,
  index,
}: {
  symbol: string;
  name: string;
  amount?: string;
  price: number | null;
  index: number;
}) {
  return (
    <div className="asset-row" style={{ animationDelay: `${index * 60}ms` }}>
      <div className="asset-coin">
        <CoinLogo symbol={symbol} />
        <div className="token-name">
          <strong>{symbol}</strong>
          <span>{name}</span>
        </div>
      </div>
      <span className="asset-price">{price !== null ? usdPrice.format(price) : "–"}</span>
      <span className="asset-amount">{amount === undefined ? <Skeleton width={80} height={18} /> : displayAmount(amount)}</span>
      <span className="asset-value">
        {amount === undefined ? <Skeleton width={60} height={14} /> : price !== null ? usd.format(units(amount) * price) : "–"}
      </span>
    </div>
  );
}

/** What the vault's pool shares would take out now, added up per token, in stroops. */
function pooledTokens(shares: PoolShare[]): [TokenSymbol, bigint][] {
  return TOKEN_SYMBOLS.map((t): [TokenSymbol, bigint] => [
    t,
    shares.reduce((sum, s) => sum + BigInt(s.withdraw[pairTokens(s.pair).indexOf(t)] ?? "0"), 0n),
  ]).filter(([, v]) => v > 0n);
}

/** What the vault has in the swap pools, where it earns part of every swap's fee. */
function EarnRow({ shares, value, index }: { shares: PoolShare[]; value: number | null; index: number }) {
  return (
    <div className="asset-row" style={{ animationDelay: `${index * 60}ms` }}>
      <div className="asset-coin">
        <span className="token-badge token-earn" aria-hidden="true">
          <Icon name="spark" size={20} />
        </span>
        <div className="token-name">
          <strong>Earn</strong>
          <span>{shares.length > 1 ? "In the swap pools" : `In the ${shares[0].pair} pool`}</span>
        </div>
      </div>
      <span className="asset-price">–</span>
      <span className="asset-amount asset-pair">
        {pooledTokens(shares).map(([t, v]) => (
          <span key={t}>
            {displayAmount(v, 2)} {t}
          </span>
        ))}
      </span>
      <span className="asset-value">{value !== null ? usd.format(value) : "–"}</span>
    </div>
  );
}

/**
 * The vault's part of the swap pools, read again whenever `key` changes and
 * every minute. Undefined while loading, null when it could not be read.
 */
function useEarn(info: RelayerInfo | null, address: string, key: string): PoolShare[] | null | undefined {
  const [share, setShare] = useState<PoolShare[] | null | undefined>(undefined);
  useEffect(() => {
    if (!info) return;
    let cancelled = false;
    const load = () =>
      readEarn(info, address)
        .then((s) => !cancelled && setShare(s))
        // Keep the last amount known over nothing.
        .catch(() => !cancelled && setShare((s) => s ?? null));
    void load();
    const timer = setInterval(() => document.visibilityState === "visible" && void load(), 60_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [info, address, key]);
  return share;
}

/** How the total splits between the coins and what earns in the pools, as one bar. */
function Allocation({ values }: { values: [string, number][] }) {
  const parts = values.filter(([, v]) => v > 0);
  const sum = parts.reduce((a, [, v]) => a + v, 0);
  if (sum <= 0) return null;
  const pct = parts.map(([s, v]) => [s, (v / sum) * 100] as const);
  return (
    <div className="alloc">
      <div className="alloc-bar" role="img" aria-label={pct.map(([s, p]) => `${s} ${p.toFixed(0)} percent`).join(", ")}>
        {pct.map(([s, p]) => (
          <span key={s} className={`alloc-${s.toLowerCase()}`} style={{ width: `${p}%` }} />
        ))}
      </div>
      <div className="alloc-legend">
        {pct.map(([s, p]) => (
          <span key={s}>
            <i className={`alloc-dot alloc-${s.toLowerCase()}`} /> {s} {p.toFixed(0)}%
          </span>
        ))}
      </div>
    </div>
  );
}

/** Whether this device still points at a vault from before Kikko was redeployed; null until known. */
function useEarlierVault(address: string, publicKey: Uint8Array): boolean | null {
  const [earlier, setEarlier] = useState<boolean | null>(null);
  useEffect(() => {
    let cancelled = false;
    relayer
      .legacyVaults(publicKey)
      .then((r) => !cancelled && setEarlier(r.vaults.some((v) => v.address === address)))
      .catch(() => !cancelled && setEarlier(false));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address]);
  return earlier;
}

/** Kikko was redeployed: opens this key's vault in the new deployment. */
function EarlierVault() {
  const { moveToCurrentVault, offline, networkMismatch } = useApp();
  const mounted = useMounted();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run() {
    setBusy(true);
    setError(null);
    try {
      await moveToCurrentVault();
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <Alert kind="info" title="Kikko has a safer vault for you">
      Vaults were rebuilt so that no single key at Kikko can change their code. Your own key stays the same, and your
      funds are safe where they are. Open your new vault, then bring everything over, including what you have in the swap pool. Your address
      changes: share the new one, and connect Claude and name your trusted people again.
      {error && <div className="legacy-error">{error}</div>}
      <div className="row">
        <Button busy={busy} disabled={offline || networkMismatch} onClick={() => void run()}>
          <Icon name="shield" size={16} /> Open my new vault
        </Button>
      </div>
    </Alert>
  );
}

export function Dashboard() {
  const { session, info, go, offline } = useApp();
  const address = session!.address;
  const isEarlierVault = useEarlierVault(address, session!.keypair.publicKey);
  const publicKey = session!.keypair.publicKey;
  const { data, activity, error, loading, readOnly, refresh } = useAccount(address, { activity: true });
  const localHash = useMemo(() => toHex(keyHash(publicKey)), [publicKey]);
  const [security, setSecurity] = useState<SecurityResponse | null>(null);
  useEffect(() => {
    let cancelled = false;
    relayer
      .security(address)
      .then((s) => !cancelled && setSecurity(s))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [address]);
  const recoveryUnderway = !!security && (!!security.recovery || security.votes.length > 0);
  const waitingSends = security?.scheduled.length ?? 0;
  const prices = usePrices();
  const priceOf = (t: TokenSymbol): number | null => prices?.[t] ?? null;

  const keyMismatch = !!data?.keyHash && data.keyHash !== localHash;
  // The relayer answered and says this address is not a vault: a testnet reset wiped it.
  const vaultGone = !!data && !readOnly && data.isKikko === false;

  const [moved, setMoved] = useState(0);
  const earn = useEarn(info, address, `${moved}:${data ? Object.values(data.balances).join() : ""}`);
  const earning = !!earn && earn.length > 0;

  const shownTokens: TokenSymbol[] = info?.tokens.EURC ? ["XLM", "USDC", "EURC"] : ["XLM", "USDC"];
  const values: [TokenSymbol, number][] =
    data && prices ? shownTokens.map((t) => [t, units(data.balances[t]) * (priceOf(t) ?? 0)]) : [];
  const priced = priceOf("XLM") !== null && priceOf("USDC") !== null;
  const earnValue = earning && priced ? pooledTokens(earn).reduce((sum, [t, v]) => sum + units(v.toString()) * (priceOf(t) ?? 0), 0) : null;
  // Shown once XLM and USDC are priced and the pool share is known; a token without a price adds nothing.
  const total = data && priced && earn !== undefined ? values.reduce((a, [, v]) => a + v, 0) + (earnValue ?? 0) : null;
  const shownTotal = useCountUp(total);
  // The refresh icon turns only for a refresh the user asked for, not the quiet background one.
  const [manual, setManual] = useState(false);
  useEffect(() => {
    if (!loading) setManual(false);
  }, [loading]);


  return (
    <Page wide className="dash-fit">
      <div className="dash-layout">
        <div className="dash-side">
          <section className="balance-card" aria-label="Balance">
            <div className="hero-top">
              <div className="address-row">
                <AddressChip address={address} />
                {info && <ExplorerLink href={`${info.explorer}/contract/${address}`}>Explorer</ExplorerLink>}
              </div>
              <button
                type="button"
                className={`icon-btn${manual && loading ? " spinning" : ""}`}
                onClick={() => {
                  setManual(true);
                  void refresh();
                }}
                aria-label="Refresh balances"
                disabled={loading}
              >
                <Icon name="refresh" size={16} />
              </button>
            </div>

            <div className="hero-balance">
              <span className="hero-label">{earn === null ? "Balance without your pool share" : "Total balance"}</span>
              <span className="hero-total">
                {shownTotal !== null ? (
                  usd.format(shownTotal)
                ) : data && !(priced && earn === undefined) ? (
                  <span className="hero-total-tokens">
                    {displayAmount(data.balances.XLM ?? "0", 2)} XLM · {displayAmount(data.balances.USDC ?? "0", 2)} USDC
                  </span>
                ) : (
                  <Skeleton width={200} height={40} />
                )}
              </span>
              <span className="hero-note">
                <Icon name="shield" size={14} /> Protected vault · No network fees
              </span>
            </div>
          </section>

          {vaultGone && isEarlierVault && <EarlierVault />}
          {vaultGone && isEarlierVault === false && (
            <Alert kind="warn" title="Vault not found">
              This vault no longer exists on testnet (testnet resets wipe it). Create a new one with Restore,
              using the same phrase.{" "}
              <button type="button" className="text-btn" onClick={() => go("restore")}>
                Restore with my phrase
              </button>
            </Alert>
          )}
          {keyMismatch && (
            <Alert kind="warn" title="Key mismatch">
              The key on-chain differs from the key on this device. If you rotated your key elsewhere, restore
              from your newest recovery phrase.
            </Alert>
          )}
          {error && <Alert kind="error">{error}</Alert>}
          {recoveryUnderway && (
            <Alert kind="warn" title="Someone is recovering this vault">
              Trusted people approved handing this vault to a new key. If this is not you, stop it now.{" "}
              <button type="button" className="text-btn" onClick={() => go("security")}>
                Open Security
              </button>
            </Alert>
          )}
          {waitingSends > 0 && (
            <Alert kind="info">
              {waitingSends} scheduled {waitingSends === 1 ? "send is" : "sends are"} waiting to go out.{" "}
              <button type="button" className="text-btn" onClick={() => go("security")}>
                See or cancel
              </button>
            </Alert>
          )}
          {!vaultGone && <LegacyFunds
              onMoved={() => {
                setMoved((n) => n + 1);
                void refresh();
              }}
            />}

          <nav className="panel tiles" aria-label="Actions">
            <Action icon="send" label="Send" to="send" disabled={offline || vaultGone} />
            <Action icon="receive" label="Receive" to="receive" />
            <Action icon="deposit" label="Deposit" to="deposit" />
            {pairsOf(info).length > 0 && <Action icon="swap" label="Swap" to="swap" disabled={offline || vaultGone} />}
            {info?.features?.plans === true ? (
              <Action icon="clock" label="Plans" to="plans" disabled={vaultGone} />
            ) : (
              <Action icon="move" label="Move account" to="migrate" />
            )}
            {info?.features?.treasury === true && <Action icon="users" label="Treasury" to="treasury" disabled={offline || vaultGone} />}
            {info?.features?.records === true && !!info.records && <Action icon="doc" label="Records" to="records" disabled={offline || vaultGone} />}
            {info?.x402?.demo && <Action icon="globe" label="x402 pay" to="x402" disabled={offline || vaultGone} />}
            <Action icon="spark" label="Claude" to="claude" />
            <Action icon="check" label="Verify" to="verify" />
            <Action icon="shield" label="Security" to="security" />
            <Action icon="settings" label="Settings" to="settings" />
          </nav>

          {!vaultGone && <ReceiveCard address={address} />}
        </div>

        <div className="dash-main">
          <section className="panel dash-panel" aria-label="Assets">
            <div className="dash-panel-head">
              <h3>Assets</h3>
              {readOnly && !vaultGone ? (
                <span className="muted small">Read from Stellar directly</span>
              ) : prices ? (
                <span className="muted small">Prices from Chainlink</span>
              ) : null}
            </div>
            {!vaultGone && (
              <>
                <Allocation values={earnValue !== null ? [...values, ["Earn", earnValue]] : values} />
                <div className="assets" role="table" aria-label="Your tokens">
                  <div className="asset-row asset-head" role="row">
                    <span>Token</span>
                    <span className="asset-price">Price</span>
                    <span>Amount</span>
                    <span>Value</span>
                  </div>
                  <TokenRow index={0} symbol="XLM" name="Stellar Lumens" amount={data?.balances.XLM} price={priceOf("XLM")} />
                  <TokenRow index={1} symbol="USDC" name="USD Coin" amount={data?.balances.USDC} price={priceOf("USDC")} />
                  {info?.tokens.EURC && (
                    <TokenRow index={2} symbol="EURC" name="Euro Coin" amount={data ? (data.balances.EURC ?? "0") : undefined} price={priceOf("EURC")} />
                  )}
                  {earning && <EarnRow index={3} shares={earn} value={earnValue} />}
                </div>
              </>
            )}
          </section>

          <section className="panel dash-panel dash-activity" aria-label="Recent activity">
            <div className="dash-panel-head">
              <h3>Recent activity</h3>
              {info && (
                <ExplorerLink href={`${info.explorer}/contract/${address}`}>All on explorer</ExplorerLink>
              )}
            </div>
            <div className="dash-scroll">
              {vaultGone ? null : activity && info ? (
                <ActivityList items={activity} info={info} />
              ) : loading ? (
                <ActivitySkeleton />
              ) : (
                <p className="muted small">Activity is not available right now.</p>
              )}
            </div>
          </section>
        </div>
      </div>
    </Page>
  );
}
