import { useMemo, useRef, useState } from "react";
import { StrKey } from "@stellar/stellar-sdk";
import { fromStroops, toStroops } from "@kikko/sdk";
import { CoinLogo } from "../components/CoinLogo";
import { ClassicPanel } from "../components/ClassicPanel";
import { useApp } from "../state";
import { Alert, BackLink, BusyPanel, Button, CopyButton, ExplorerLink, Field, Icon, Page } from "../components/ui";
import { UnlockForm } from "./Unlock";
import { useClassicWallet } from "../lib/useClassicWallet";
import { spendableOf } from "../lib/horizon";
import { moveFunds, stageLabel, type MoveStage } from "../lib/migrate";
import { displayAmount, errorMessage, normalizeAmount, shortAddress } from "../lib/format";
import { useMounted } from "../lib/useMounted";
import type { PayRequest } from "../lib/payment";

/** Opened from a payment link: shows what is asked and lets the visitor pay it. */
export function PayRequestScreen() {
  const { payRoute, vault, session, go, info } = useApp();

  if (!payRoute || payRoute.invalid || !info) {
    return (
      <Page>
        <div className="panel stack">
          <BackLink onClick={() => go("home")} />
          <div className="panel-head">
            <h2>This payment link is not valid</h2>
            <p className="muted">
              It may have been cut off when it was copied. Ask the person for a new link, or check that
              you opened all of it.
            </p>
          </div>
          <Button onClick={() => go("home")}>Go to Kikko</Button>
        </div>
      </Page>
    );
  }

  const req = payRoute.request;
  const own = session?.address === req.to;

  return (
    <Page>
      <div className="panel stack">
        <BackLink onClick={() => go("home")} />
        <RequestSummary req={req} />

        {own ? (
          <Alert kind="info" title="This is your own request">
            Share this link with the person who should pay you.
          </Alert>
        ) : vault && session ? (
          <PayFromVault req={req} />
        ) : vault ? (
          <>
            <div className="panel-head">
              <h3>Pay from your Kikko vault</h3>
              <p className="muted">Enter your password to unlock your vault first.</p>
            </div>
            <UnlockForm />
          </>
        ) : null}

        {/* A wallet pays through the vault factory, which only accepts Kikko vaults as recipients. */}
        {!own && StrKey.isValidContract(req.to) && <PayFromWallet req={req} hasVault={!!vault} />}
        {!own && !vault && !StrKey.isValidContract(req.to) && (
          <Alert kind="info" title="Pay from any Stellar wallet">
            Send {req.amount === null ? req.token : `${displayAmount(req.amount)} ${req.token}`} to this address:
            <code className="break address-full">{req.to}</code>
            <CopyButton text={req.to} label="Copy address" />
          </Alert>
        )}
      </div>
    </Page>
  );
}

function RequestSummary({ req }: { req: PayRequest }) {
  return (
    <div className="stack center pay-summary">
      <span className="muted">Payment request</span>
      <div className="pay-amount">
        <CoinLogo symbol={req.token} size={28} decorative />
        <strong>{req.amount === null ? `Any amount of ${req.token}` : `${displayAmount(req.amount)} ${req.token}`}</strong>
      </div>
      {req.note && <p className="pay-note">“{req.note}”</p>}
      <span className="muted small">
        To <code title={req.to}>{shortAddress(req.to, 6, 6)}</code>
      </span>
    </div>
  );
}

function PayFromVault({ req }: { req: PayRequest }) {
  const { payFromVault } = useApp();
  return (
    <div className="stack">
      <Button block onClick={() => payFromVault(req)}>
        <Icon name="send" size={16} /> Pay from my vault
      </Button>
      <p className="muted small center">Gasless: you review and sign it on the next screen.</p>
    </div>
  );
}

/** Pays the request from a normal Stellar wallet, for visitors without a vault here. */
function PayFromWallet({ req, hasVault }: { req: PayRequest; hasVault: boolean }) {
  const { info, go, networkMismatch } = useApp();
  const [open, setOpen] = useState(!hasVault);
  const w = useClassicWallet(info!);
  const mounted = useMounted();
  const inflight = useRef(false);
  const [amount, setAmount] = useState(req.amount === null ? "" : fromStroops(req.amount));
  const [stage, setStage] = useState<MoveStage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hash, setHash] = useState<string | null>(null);

  const max = w.amounts ? spendableOf(w.amounts, req.token) : 0n;
  const parsed = useMemo(() => {
    if (!amount.trim()) return { value: null as bigint | null, error: null as string | null };
    try {
      const v = BigInt(toStroops(normalizeAmount(amount)));
      if (v <= 0n) return { value: null, error: "Amount must be greater than zero" };
      if (w.amounts && v > max) return { value: null, error: `More than you can send (${displayAmount(max)} ${req.token})` };
      return { value: v, error: null };
    } catch (e) {
      return { value: null, error: errorMessage(e) };
    }
  }, [amount, max, req.token, w.amounts]);

  async function pay() {
    if (!info || !w.address || parsed.value === null || inflight.current) return;
    if (networkMismatch) {
      setError("This Kikko service points to a different network. Paying is turned off.");
      return;
    }
    if (w.address === req.to) {
      setError("This wallet is the one that asked for the payment.");
      return;
    }
    inflight.current = true;
    setError(null);
    setStage("prepare");
    try {
      const res = await moveFunds({
        info,
        from: w.address,
        to: req.to,
        items: [{ token: info.tokens[req.token], amount: parsed.value }],
        onStage: (st) => mounted.current && setStage(st),
      });
      if (mounted.current) setHash(res.hash);
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      inflight.current = false;
      if (mounted.current) setStage(null);
    }
  }

  if (hash && info) {
    return (
      <div className="stack center">
        <div className="success-mark">
          <Icon name="check" size={28} />
        </div>
        <h2>Paid</h2>
        <p className="muted">
          {parsed.value !== null ? `${displayAmount(parsed.value)} ${req.token}` : req.token} sent to{" "}
          {shortAddress(req.to, 6, 6)}.
        </p>
        <ExplorerLink href={`${info.explorer}/tx/${hash}`}>View transaction</ExplorerLink>
        <Button block onClick={() => go("home")}>
          Done
        </Button>
      </div>
    );
  }
  if (stage) return <BusyPanel title={stageLabel[stage]} detail="Approve the request in your wallet when it appears." />;

  if (!open) {
    return (
      <button type="button" className="text-btn center" onClick={() => setOpen(true)}>
        Pay with a different Stellar wallet instead
      </button>
    );
  }

  return (
    <div className="stack pay-wallet">
      <div className="panel-head">
        <h3>Pay with a Stellar wallet</h3>
        <p className="muted">Connect any Stellar wallet. It signs and pays a tiny network fee.</p>
      </div>
      <ClassicPanel w={w} />
      {w.account && w.amounts && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void pay();
          }}
        >
          <Field label={`Amount (${req.token})`} error={parsed.error}>
            <input
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="0.0"
              autoComplete="off"
              readOnly={req.amount !== null}
            />
          </Field>
          {error && <Alert kind="error">{error}</Alert>}
          <Button type="submit" block disabled={parsed.value === null || networkMismatch}>
            Pay {parsed.value !== null ? `${displayAmount(parsed.value)} ${req.token}` : ""}
          </Button>
        </form>
      )}
      {!hasVault && (
        <p className="muted small center">
          No wallet yet?{" "}
          <button type="button" className="text-btn" onClick={() => go("create")}>
            Create a Kikko vault
          </button>{" "}
          and open this link again.
        </p>
      )}
    </div>
  );
}
