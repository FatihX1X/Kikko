import type { ClassicWallet } from "../lib/useClassicWallet";
import { CoinLogo } from "./CoinLogo";
import { displayAmount } from "../lib/format";
import { Alert, AddressChip, Button, Icon, Spinner } from "./ui";

/** Wallet connection + what is available to move, shared by Deposit and the migration wizard. */
export function ClassicPanel({ w }: { w: ClassicWallet }) {
  if (!w.address) {
    return (
      <div className="stack">
        {w.error && <Alert kind="error">{w.error}</Alert>}
        <Button block busy={w.busy} onClick={() => void w.connect()}>
          <Icon name="wallet" size={16} /> Connect a Stellar wallet
        </Button>
        <p className="muted small">
          Works with Stellar browser wallets. Kikko never sees your wallet's secret key.
        </p>
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="kv">
        <span>Connected</span>
        <AddressChip address={w.address} />
      </div>

      {w.busy && !w.loaded && (
        <div className="inline-busy">
          <Spinner size={16} /> Reading your account…
        </div>
      )}

      {w.loaded && !w.account && (
        <Alert kind="warn" title="This account does not exist on testnet yet">
          It has no funds. On testnet you can create and fund it for free with Friendbot.
        </Alert>
      )}
      {w.loaded && !w.account && (
        <Button busy={w.busy} onClick={() => void w.fund()}>
          Fund with Friendbot
        </Button>
      )}

      {w.account && w.amounts && (
        <div className="tokens">
          <div className="token-row">
            <CoinLogo symbol="XLM" />
            <div className="token-name">
              <strong>XLM</strong>
              <span>Can move · {displayAmount(w.amounts.xlm)}</span>
            </div>
            <div className="token-amount">{displayAmount(w.account.xlm)}</div>
          </div>
          <div className="token-row">
            <CoinLogo symbol="USDC" />
            <div className="token-name">
              <strong>USDC</strong>
              <span>
                {w.account.usdc === null ? "No USDC trustline" : `Can move · ${displayAmount(w.amounts.usdc)}`}
              </span>
            </div>
            <div className="token-amount">{w.account.usdc === null ? "–" : displayAmount(w.account.usdc)}</div>
          </div>
          {w.account.eurc !== null && (
            <div className="token-row">
              <CoinLogo symbol="EURC" />
              <div className="token-name">
                <strong>EURC</strong>
                <span>Can move · {displayAmount(w.amounts.eurc)}</span>
              </div>
              <div className="token-amount">{displayAmount(w.account.eurc)}</div>
            </div>
          )}
          <p className="muted small">
            Stellar keeps a reserve of {displayAmount(w.amounts.reserve)} XLM locked on this account, and
            we leave 1 XLM for the network fee.
          </p>
        </div>
      )}

      {w.error && <Alert kind="error">{w.error}</Alert>}

      <div className="row">
        <Button variant="quiet" onClick={() => void w.disconnect()} disabled={w.busy}>
          Use a different wallet
        </Button>
        <Button variant="quiet" onClick={() => void w.refresh()} disabled={w.busy}>
          <Icon name="refresh" size={14} /> Refresh
        </Button>
      </div>
    </div>
  );
}
