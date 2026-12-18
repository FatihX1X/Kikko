import { keyHash, toHex, type ActivityItem, type RelayerInfo, type SecurityResponse } from "@kikko/sdk";
import { CoinLogo } from "../components/CoinLogo";
import { useEffect, useMemo, useRef, useState } from "react";
import { useApp, type Screen } from "../state";
import {
  Alert,
  AddressChip,
  Button,
  ExplorerLink,
  Icon,
  Page,
  Skeleton,
  type IconName,
} from "../components/ui";
import { relayer } from "../lib/config";
import { LegacyFunds } from "../components/LegacyFunds";
import { poolMove } from "../lib/swap";
import { displayAmount, relativeTime, shortAddress } from "../lib/format";
import { useAccount } from "../lib/useAccount";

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

function activityText(a: ActivityItem, all: ActivityItem[], pool?: string): string {
  let amount = "";
  try {
    if (a.amount !== null && a.token) amount = `${displayAmount(a.amount)} ${a.token}`;
  } catch {
    amount = a.token ?? "";
  }
  const other = a.counterparty ? shortAddress(a.counterparty, 6, 4) : "";
  // Transfers with the swap pool are swaps or liquidity moves, told apart by the other legs.
  switch (poolMove(a, all, pool)) {
    case "swap":
      return a.kind === "out" ? `Swapped ${amount}`.trim() : `Got ${amount} from a swap`.trim();
    case "add":
      return `Added ${amount} to the swap pool`.trim();
    case "remove":
      return `Took ${amount} out of the swap pool`.trim();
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
    default:
      return "shield";
  }
}

function ActivityList({ items, info }: { items: ActivityItem[]; info: RelayerInfo }) {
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
            <span className="activity-text" title={a.counterparty ?? undefined}>{activityText(a, items, info?.swap)}</span>
            <span className="muted small">{relativeTime(a.time)}</span>
          </div>
          <ExplorerLink href={`${info.explorer}/tx/${a.hash}`}>View</ExplorerLink>
        </li>
      ))}
    </ul>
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

/** The XLM price in USDC, read from the swap pool's reserves. Null when there is no pool. */
function useXlmPrice(info: RelayerInfo | null): number | null {
  const [price, setPrice] = useState<number | null>(null);
  const hasPool = info?.features?.swap === true && !!info.swap;
  useEffect(() => {
    if (!hasPool) return;
    let cancelled = false;
    relayer
      .swapQuote("XLM", "10000000")
      .then((q) => {
        const x = Number(q.reserves.XLM);
        const u = Number(q.reserves.USDC);
        if (!cancelled && x > 0 && u > 0) setPrice(u / x);
      })
      .catch(() => {
        /* no price: values are simply not shown */
      });
    return () => {
      cancelled = true;
    };
  }, [hasPool]);
  return hasPool ? price : null;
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
    <div className="token-row" style={{ animationDelay: `${index * 60}ms` }}>
      <CoinLogo symbol={symbol} />
      <div className="token-name">
        <strong>{symbol}</strong>
        <span>{price !== null ? usdPrice.format(price) : name}</span>
      </div>
      <div className="token-amount">
        {amount === undefined ? (
          <Skeleton width={90} height={20} />
        ) : (
          <>
            <span>{displayAmount(amount)}</span>
            {price !== null && <small>{usd.format(units(amount) * price)}</small>}
          </>
        )}
      </div>
    </div>
  );
}

export function Dashboard() {
  const { session, info, go, offline } = useApp();
  const address = session!.address;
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
  const xlmPrice = useXlmPrice(info);

  const keyMismatch = !!data?.keyHash && data.keyHash !== localHash;
  // The relayer answered and says this address is not a vault: a testnet reset wiped it.
  const vaultGone = !!data && !readOnly && data.isKikko === false;

  const total =
    data && xlmPrice !== null ? units(data.balances.XLM) * xlmPrice + units(data.balances.USDC) : null;
  const shownTotal = useCountUp(total);
  // The refresh icon turns only for a refresh the user asked for, not the quiet background one.
  const [manual, setManual] = useState(false);
  useEffect(() => {
    if (!loading) setManual(false);
  }, [loading]);

  return (
    <Page wide className="dash-fit">
      <section className="panel hero-card">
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
          <span className="hero-label">Total balance</span>
          <span className="hero-total">
            {shownTotal !== null ? (
              usd.format(shownTotal)
            ) : data ? (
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

        {vaultGone && (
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
        {!vaultGone && <LegacyFunds onMoved={() => void refresh()} />}

        <nav className="tiles" aria-label="Actions">
          <Action icon="send" label="Send" to="send" disabled={offline || vaultGone} />
          <Action icon="receive" label="Receive" to="receive" />
          <Action icon="deposit" label="Deposit" to="deposit" />
          {info?.features?.swap === true && !!info.swap && <Action icon="swap" label="Swap" to="swap" disabled={offline || vaultGone} />}
          <Action icon="move" label="Move account" to="migrate" />
          {info?.features?.treasury === true && <Action icon="users" label="Treasury" to="treasury" disabled={offline || vaultGone} />}
          {info?.features?.records === true && !!info.records && <Action icon="doc" label="Records" to="records" disabled={offline || vaultGone} />}
          <Action icon="shield" label="Security" to="security" />
          <Action icon="settings" label="Settings" to="settings" />
        </nav>
      </section>

      <div className="dash-grid">
        <section className="panel dash-panel" aria-label="Assets">
          <div className="dash-panel-head">
            <h3>Assets</h3>
            {readOnly && !vaultGone && <span className="muted small">Read from Stellar directly</span>}
          </div>
          {!vaultGone && (
            <div className="tokens">
              <TokenRow index={0} symbol="XLM" name="Stellar Lumens" amount={data?.balances.XLM} price={xlmPrice} />
              <TokenRow index={1} symbol="USDC" name="USD Coin" amount={data?.balances.USDC} price={xlmPrice !== null ? 1 : null} />
            </div>
          )}
        </section>

        <section className="panel dash-panel" aria-label="Recent activity">
          <div className="dash-panel-head">
            <h3>Recent activity</h3>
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
    </Page>
  );
}
