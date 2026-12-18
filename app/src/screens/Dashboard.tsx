import { keyFingerprint, keyHash, toHex, type ActivityItem, type RelayerInfo, type SecurityResponse } from "@kikko/sdk";
import { CoinLogo } from "../components/CoinLogo";
import { useEffect, useMemo, useState } from "react";
import { relayer } from "../lib/config";
import { LegacyFunds } from "../components/LegacyFunds";
import { useApp, type Screen } from "../state";
import {
  Alert,
  AddressChip,
  Button,
  ExplorerLink,
  Icon,
  Page,
  Spinner,
  type IconName,
} from "../components/ui";
import { displayAmount, relativeTime, shortAddress } from "../lib/format";
import { poolMove } from "../lib/swap";
import { useAccount } from "../lib/useAccount";

function Action({ icon, label, to, disabled }: { icon: IconName; label: string; to: Screen; disabled?: boolean }) {
  const { go } = useApp();
  return (
    <button type="button" className="action" onClick={() => go(to)} disabled={disabled} title={disabled ? "Unavailable right now" : undefined}>
      <span className="action-icon">
        <Icon name={icon} size={20} />
      </span>
      <span>{label}</span>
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
  const shown = items.filter((a) => a && typeof a.hash === "string").slice(0, 10);
  return (
    <section className="panel stack" aria-label="Recent activity">
      <div className="panel-title">
        <h3>Recent activity</h3>
      </div>
      {shown.length === 0 ? (
        <p className="muted activity-empty">No activity yet. Receive or send funds and it will show up here.</p>
      ) : (
        <ul className="activity">
          {shown.map((a) => (
            <li key={a.id || `${a.hash}-${a.kind}`} className={`activity-item activity-${a.kind}`}>
              <span className="activity-icon">
                <Icon name={activityIcon(a.kind)} size={16} />
              </span>
              <div className="activity-main">
                <span className="activity-text" title={a.counterparty ?? undefined}>{activityText(a, items, info?.swap)}</span>
                <span className="muted small">{relativeTime(a.time)}</span>
              </div>
              <ExplorerLink href={`${info.explorer}/tx/${a.hash}`}>View</ExplorerLink>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function TokenRow({ symbol, name, amount, loading }: { symbol: string; name: string; amount?: string; loading: boolean }) {
  return (
    <div className="token-row">
      <CoinLogo symbol={symbol} />
      <div className="token-name">
        <strong>{symbol}</strong>
        <span>{name}</span>
      </div>
      <div className="token-amount">
        {amount === undefined ? (loading ? <Spinner size={14} /> : "–") : displayAmount(amount)}
      </div>
    </div>
  );
}

export function Dashboard() {
  const { session, info, go, offline } = useApp();
  const address = session!.address;
  const publicKey = session!.keypair.publicKey;
  const { data, activity, error, loading, readOnly, refresh } = useAccount(address, { activity: true });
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
  const fingerprint = useMemo(() => keyFingerprint(publicKey), [publicKey]);
  const localHash = useMemo(() => toHex(keyHash(publicKey)), [publicKey]);

  const keyMismatch = !!data?.keyHash && data.keyHash !== localHash;
  // The relayer answered and says this address is not a vault: a testnet reset wiped it.
  const vaultGone = !!data && !readOnly && data.isKikko === false;

  return (
    <Page wide>
      <div className="dash">
        <div className="stack">
          <section className="panel balance-card">
            <div className="panel-title">
              <h2>Your vault</h2>
              <button type="button" className="icon-btn" onClick={() => void refresh()} aria-label="Refresh balances" disabled={loading}>
                {loading ? <Spinner size={16} /> : <Icon name="refresh" size={16} />}
              </button>
            </div>
            <div className="address-row">
              <AddressChip address={address} />
              {info && <ExplorerLink href={`${info.explorer}/contract/${address}`}>Explorer</ExplorerLink>}
            </div>
            {vaultGone ? (
              <Alert kind="warn" title="Vault not found">
                This vault no longer exists on testnet (testnet resets wipe it). Create a new one with
                Restore, using the same phrase.
              </Alert>
            ) : (
              <div className="tokens">
                <TokenRow symbol="XLM" name="Stellar Lumens" amount={data?.balances.XLM} loading={loading} />
                <TokenRow symbol="USDC" name="USD Coin" amount={data?.balances.USDC} loading={loading} />
              </div>
            )}
            {vaultGone && (
              <Button onClick={() => go("restore")}>
                <Icon name="key" size={16} /> Restore with my phrase
              </Button>
            )}
            {readOnly && !vaultGone && (
              <p className="muted small">
                Balances are read directly from Stellar because the Kikko service is unavailable.
              </p>
            )}
            {error && <Alert kind="error">{error}</Alert>}
          </section>

          {!vaultGone && <LegacyFunds onMoved={() => void refresh()} />}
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

          <section className="actions">
            <Action icon="send" label="Send" to="send" disabled={offline || vaultGone} />
            <Action icon="receive" label="Receive" to="receive" />
            <Action icon="deposit" label="Deposit" to="deposit" />
            {info?.features?.swap === true && !!info.swap && <Action icon="swap" label="Swap" to="swap" disabled={offline || vaultGone} />}
            <Action icon="move" label="Move account" to="migrate" />
            {info?.features?.treasury === true && <Action icon="users" label="Treasury" to="treasury" disabled={offline || vaultGone} />}
            {info?.features?.records === true && !!info.records && <Action icon="doc" label="Signed records" to="records" disabled={offline || vaultGone} />}
            <Action icon="shield" label="Security" to="security" />
            <Action icon="settings" label="Settings" to="settings" />
          </section>

          {!vaultGone && activity && info && <ActivityList items={activity} info={info} />}
        </div>

        <aside className="panel security">
          <div className="security-head">
            <span className="shield-badge">
              <Icon name="shield" size={22} />
            </span>
            <div>
              <h3>Post-quantum protected</h3>
              <span className="muted">ML-DSA-65 (FIPS 204)</span>
            </div>
          </div>
          <ul className="checks">
            <li>
              <Icon name="check" size={16} />
              <span>No Ed25519 key behind this account</span>
            </li>
            <li>
              <Icon name="check" size={16} />
              <span>Fees sponsored. You pay 0 XLM</span>
            </li>
            <li>
              <Icon name="check" size={16} />
              <span>Key held in memory only while unlocked</span>
            </li>
            {data?.keyHash && !keyMismatch && (
              <li>
                <Icon name="check" size={16} />
                <span>On-chain key matches this device</span>
              </li>
            )}
          </ul>
          {keyMismatch && (
            <Alert kind="warn" title="Key mismatch">
              The key on-chain differs from the key on this device. If you rotated your key elsewhere,
              restore from your newest recovery phrase.
            </Alert>
          )}
          <div className="kv">
            <span>Key fingerprint</span>
            <code className="fingerprint">{fingerprint}</code>
          </div>
          <div className="kv">
            <span>Network</span>
            <span>{info?.network ?? "Stellar testnet"}</span>
          </div>
          <div className="mini-cta">
            <p className="muted">Got a regular Stellar account? Move everything to this vault in one minute.</p>
            <MoveButton />
          </div>
        </aside>
      </div>
    </Page>
  );
}

function MoveButton() {
  const { go } = useApp();
  return (
    <Button variant="ghost" onClick={() => go("migrate")}>
      <Icon name="move" size={16} /> Move an account
    </Button>
  );
}
