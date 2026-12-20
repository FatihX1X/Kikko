import { useEffect, useMemo, useRef, useState } from "react";
import { tokensOf } from "../lib/tokens";
import { RecipientField } from "../components/RecipientField";
import { useContacts } from "../lib/contacts";
import { CoinLogo } from "../components/CoinLogo";
import { StrKey } from "@stellar/stellar-sdk";
import {
  describeAuthEntries,
  fromStroops,
  prepareSignatures,
  toStroops,
  type Action,
  type InvocationSummary,
  type PrepareResponse,
  type SecurityResponse,
  type TokenSymbol,
} from "@kikko/sdk";
import { useApp } from "../state";
import {
  Alert,
  BackLink,
  BusyPanel,
  Button,
  ExplorerLink,
  Field,
  Icon,
  Page,
} from "../components/ui";
import {
  displayAmount,
  errorMessage,
  isAmbiguousSubmitError,
  nextPaint,
  normalizeAmount,
  shortAddress,
} from "../lib/format";
import { useMounted } from "../lib/useMounted";
import { matchesTransfer, prettySummary, sentence } from "../lib/describe";
import { useAccount } from "../lib/useAccount";
import { relayer } from "../lib/config";
import { allowanceLeft, durationText } from "../lib/security";
import { useOwnerAction } from "../lib/useOwnerAction";

type TransferAction = Extract<Action, { type: "transfer" }>;

interface Prepared {
  action: TransferAction;
  prep: PrepareResponse;
  summaries: InvocationSummary[];
  at: number;
  matches: boolean;
}

// Signatures are valid for ~60 ledgers (about 5 minutes). Refresh before that.
const STALE_AFTER_MS = 150_000;
/** What the network says when the signed entry ran past its last valid ledger. */
const EXPIRED = /expir|stale/i;

type Phase = "form" | "preparing" | "review" | "signing" | "done" | "unsure";

/** The signature went out but the reply was lost: the transfer may or may not have happened. */
class SentUnsure extends Error {}

export function Send() {
  const { session, info, go, offline, health, networkMismatch, sendPrefill, clearSendPrefill } = useApp();
  const mounted = useMounted();
  const inflight = useRef(false);
  const address = session!.address;
  const { data, refresh } = useAccount(address);

  // Paying a request from a link fills the form in once; the user still reviews and signs.
  const [request] = useState(sendPrefill);
  useEffect(() => {
    if (sendPrefill) clearSendPrefill();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [token, setToken] = useState<TokenSymbol>(request?.token ?? "XLM");
  const [to, setTo] = useState(request?.to ?? "");
  const [amount, setAmount] = useState(request?.amount ? fromStroops(request.amount) : "");
  const [phase, setPhase] = useState<Phase>("form");
  const [error, setError] = useState<string | null>(null);
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [hash, setHash] = useState<string | null>(null);
  const [showTech, setShowTech] = useState(false);
  const [pending, setPending] = useState(false);
  const [security, setSecurity] = useState<SecurityResponse | null>(null);
  const [scheduled, setScheduled] = useState<string | null>(null);
  const scheduler = useOwnerAction();
  const contacts = useContacts();

  // The vault's daily limit decides whether a send goes now or waits.
  useEffect(() => {
    relayer
      .security(address)
      .then((s) => mounted.current && setSecurity(s))
      .catch(() => undefined);
  }, [address, mounted]);

  const balance = data?.balances[token];

  const toError = useMemo(() => {
    const v = to.trim();
    if (!v) return null;
    if (!StrKey.isValidEd25519PublicKey(v) && !StrKey.isValidContract(v)) {
      return "Enter a valid Stellar address (starts with G or C)";
    }
    if (v === address) return "You cannot send to your own vault. Enter a different recipient.";
    return null;
  }, [to, address]);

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

  const sendingPaused = offline || health?.payers?.funded === 0;
  const left = allowanceLeft(security, token);
  const overLimit = !!parsed.stroops && left !== null && BigInt(parsed.stroops) > left;
  const fieldsValid = !!to.trim() && !toError && !!parsed.stroops && balance !== undefined && !offline && !networkMismatch;
  const formValid = fieldsValid && !overLimit;

  /** Sends an amount over the daily limit after the waiting period. */
  async function schedule() {
    if (!fieldsValid || !parsed.stroops || !security?.guard) return;
    const res = await scheduler.run({ type: "scheduleTransfer", account: address, token, to: to.trim(), amount: parsed.stroops });
    if (res && mounted.current) {
      setHash(res.hash);
      setScheduled(durationText(security.guard.delay));
    }
  }

  /** Asks the relayer what must be signed and checks it against what the user entered. */
  async function prepareAction(action: TransferAction): Promise<Prepared> {
    const prep = await relayer.prepare(action);
    if (!info) throw new Error("Not connected to the relayer");
    if (prep.authEntries.length === 0) throw new Error("The relayer returned nothing to sign");
    const summaries = describeAuthEntries(prep.authEntries);
    const matches = summaries.length === 1 && matchesTransfer(summaries[0], action, info);
    return { action, prep, summaries, at: Date.now(), matches };
  }

  async function review() {
    if (!formValid || !parsed.stroops || inflight.current) return;
    inflight.current = true;
    setError(null);
    setPhase("preparing");
    try {
      const action: TransferAction = {
        type: "transfer",
        token,
        from: address,
        to: to.trim(),
        amount: parsed.stroops,
      };
      const p = await prepareAction(action);
      if (!mounted.current) return;
      setPrepared(p);
      setShowTech(false);
      setPhase("review");
    } catch (e) {
      if (!mounted.current) return;
      setError(errorMessage(e));
      setPhase("form");
    } finally {
      inflight.current = false;
    }
  }

  // Refresh the signing request before its authorization can expire while the user reads it.
  useEffect(() => {
    if (phase !== "review" || !prepared) return;
    const wait = Math.max(1000, STALE_AFTER_MS - (Date.now() - prepared.at));
    const id = window.setTimeout(async () => {
      try {
        const fresh = await prepareAction(prepared.action);
        if (mounted.current && fresh.matches) setPrepared(fresh);
      } catch {
        /* Sign & send re-prepares again if this did not work */
      }
    }, wait);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, prepared]);

  async function confirm() {
    if (!prepared || !info || !session || inflight.current) return;
    if (networkMismatch) {
      setError("This Kikko service points to a different network. Sending is turned off.");
      return;
    }
    if (offline) {
      setError("The sponsor service is unavailable right now. Try again in a moment.");
      return;
    }
    inflight.current = true;
    setError(null);
    setPhase("signing");
    try {
      let current = prepared;
      // Asks the relayer again, so the signature cannot expire before it lands on-chain.
      const refreshPrepared = async () => {
        const next = await prepareAction(current.action);
        if (!next.matches) throw new Error("The request changed while you were reviewing. Nothing was signed.");
        current = next;
        if (mounted.current) setPrepared(next);
      };
      if (Date.now() - current.at > STALE_AFTER_MS) await refreshPrepared();
      if (!current.matches) throw new Error("This request does not match what you entered. Nothing was signed.");

      const signAndSubmit = async () => {
        await nextPaint();
        // The user may have locked the vault meanwhile: never sign with a wiped key.
        if (!mounted.current) throw new Error("Cancelled");
        // Throws if any entry asks for a signature from an address other than ours.
        const signed = await prepareSignatures(current.prep, address, session.keypair, info.networkPassphrase);
        try {
          return await relayer.submit(current.action, signed);
        } catch (e) {
          // The signature has left this device. Never ask for a second one on a lost reply.
          if (isAmbiguousSubmitError(e)) throw new SentUnsure();
          throw e;
        }
      };

      let res;
      try {
        res = await signAndSubmit();
      } catch (e) {
        if (e instanceof SentUnsure || !EXPIRED.test(errorMessage(e))) throw e;
        await refreshPrepared(); // signature ran out: prepare fresh entries and sign once more
        res = await signAndSubmit();
      }
      if (!mounted.current) return;
      setPending(!!res.pending);
      setHash(res.hash);
      setPhase("done");
      void refresh();
    } catch (e) {
      if (e instanceof SentUnsure) {
        void refresh();
        if (!mounted.current) return;
        setPhase("unsure");
        return;
      }
      if (!mounted.current) return;
      setError(errorMessage(e));
      setPhase("review");
    } finally {
      inflight.current = false;
    }
  }

  function reset() {
    setTo("");
    setAmount("");
    setPrepared(null);
    setHash(null);
    setPending(false);
    setError(null);
    setPhase("form");
  }

  return (
    <Page>
      <div className="panel stack">
        {phase !== "signing" && phase !== "preparing" && (
          <BackLink onClick={() => (phase === "review" ? setPhase("form") : go("home"))} />
        )}

        {phase === "form" && !scheduled && (
          <>
            <div className="panel-head">
              <h2>Send</h2>
              <p className="muted">Gasless. The relayer pays the network fee.</p>
            </div>
            {request && (
              <Alert kind="info" title="Paying a request">
                Filled in from a payment link{request.note ? `: “${request.note}”` : ""}. Check the recipient and
                amount before you sign.
              </Alert>
            )}
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault();
                void review();
              }}
            >
              <div className="field">
                <span className="field-label">Token</span>
                <div className="segmented" role="radiogroup" aria-label="Token">
                  {tokensOf(info).map((t) => (
                    <button
                      key={t}
                      type="button"
                      role="radio"
                      aria-checked={token === t}
                      className={token === t ? "on" : ""}
                      onClick={() => setToken(t)}
                    >
                      <CoinLogo symbol={t} size={20} decorative />
                      {t}
                    </button>
                  ))}
                </div>
                <span className="field-hint">
                  Available: {balance === undefined ? "…" : `${displayAmount(balance)} ${token}`}
                </span>
              </div>

              <RecipientField value={to} onChange={setTo} error={toError} exclude={address} />

              <Field label="Amount" error={parsed.error}>
                <div className="input-with-btn">
                  <input
                    inputMode="decimal"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    placeholder="0.0"
                    autoComplete="off"
                  />
                  <button
                    type="button"
                    className="chip-btn"
                    disabled={!balance || balance === "0" || offline}
                    onClick={() => balance && setAmount(fromStroops(balance))}
                  >
                    Max
                  </button>
                </div>
              </Field>

              {offline && (
                <Alert kind="warn" title="Sending is unavailable">
                  The sponsor service that pays the network fee cannot be reached right now. Your funds are
                  safe; try again in a moment.
                </Alert>
              )}
              {!offline && sendingPaused && (
                <Alert kind="info">Sponsored transactions are paused for now. Sending may fail until they resume.</Alert>
              )}
              {networkMismatch && (
                <Alert kind="error" title="Sending is turned off">
                  This Kikko service points to a different network than this app.
                </Alert>
              )}
              {overLimit && security?.guard && (
                <Alert kind="info" title="Over your daily limit">
                  You can send {displayAmount(left ?? 0n)} {token} more today. Larger sends wait{" "}
                  {durationText(security.guard.delay)} before they go out, and you can cancel them until then.
                </Alert>
              )}
              {scheduler.error && <Alert kind="error">{scheduler.error}</Alert>}
              {scheduler.unsure && (
                <Alert kind="warn">Your signature was sent, but the reply was lost. Check Security before trying again.</Alert>
              )}
              {error && <Alert kind="error">{error}</Alert>}
              {overLimit ? (
                <Button type="button" disabled={!fieldsValid} busy={scheduler.busy} block onClick={() => void schedule()}>
                  <Icon name="lock" size={16} /> Sign &amp; schedule
                </Button>
              ) : (
                <Button type="submit" disabled={!formValid} block>
                  Review
                </Button>
              )}
            </form>
          </>
        )}

        {phase === "form" && scheduled && hash && info && (
          <div className="stack center">
            <div className="success-mark">
              <Icon name="check" size={28} />
            </div>
            <h2>Scheduled</h2>
            <p className="muted">
              {amount} {token} goes to {contacts.nameOf(to.trim()) ?? shortAddress(to.trim(), 6, 6)} in about {scheduled}. You can cancel it until
              then in Security.
            </p>
            <ExplorerLink href={`${info.explorer}/tx/${hash}`}>View transaction</ExplorerLink>
            <div className="row row-center">
              <Button variant="ghost" onClick={() => go("security")}>
                Open Security
              </Button>
              <Button onClick={() => go("home")}>Back to vault</Button>
            </div>
          </div>
        )}

        {phase === "preparing" && (
          <BusyPanel title="Preparing your transfer…" detail="Asking the relayer what needs to be authorized." />
        )}

        {phase === "review" && prepared && info && (
          <>
            <div className="panel-head">
              <h2>Review and sign</h2>
              <p className="muted">Check every detail. Your signature authorizes exactly this.</p>
            </div>

            <div className="review-amount">
              <span className="muted">You send</span>
              <strong>
                {displayAmount(prepared.action.amount)} {prepared.action.token}
              </strong>
            </div>

            <div className="review-list">
              <div className="kv">
                <span>From</span>
                <code>{shortAddress(address, 8, 8)} (you)</code>
              </div>
              {contacts.nameOf(prepared.action.to) && (
                <div className="kv">
                  <span>To</span>
                  <strong>{contacts.nameOf(prepared.action.to)}</strong>
                </div>
              )}
              <div className="kv kv-wrap">
                <span>{contacts.nameOf(prepared.action.to) ? "Address" : "To"}</span>
                <code className="break">{prepared.action.to}</code>
              </div>
              <div className="kv">
                <span>Network fee</span>
                <span className="ok-text">Sponsored · you pay 0 XLM</span>
              </div>
            </div>

            <div className="auth-box">
              <span className="field-label">You are authorizing</span>
              {prepared.summaries.map((s, i) => (
                <div key={i}>
                  <p className="auth-line">
                    <Icon name="key" size={15} /> {sentence(s, info, address)}
                  </p>
                  {s.subInvocations.map((sub, j) => (
                    <p key={j} className="auth-line auth-sub">
                      then: {sentence(sub, info, address)}
                    </p>
                  ))}
                </div>
              ))}
              <button type="button" className="text-btn" onClick={() => setShowTech((v) => !v)}>
                {showTech ? "Hide" : "Show"} technical details
              </button>
              {showTech && <pre className="tech">{prepared.summaries.map(prettySummary).join("\n")}</pre>}
            </div>

            {!prepared.matches && (
              <Alert kind="error" title="Does not match your request">
                What the relayer asked you to sign is different from the transfer you entered. Do not
                sign. Go back and try again.
              </Alert>
            )}
            {prepared.matches && prepared.summaries.some((s) => s.subInvocations.length > 0) && (
              <Alert kind="warn">This authorization also covers nested calls. Review them above.</Alert>
            )}
            {error && <Alert kind="error">{error}</Alert>}

            <div className="row">
              <Button variant="ghost" onClick={() => setPhase("form")}>
                Edit
              </Button>
              <Button onClick={() => void confirm()} disabled={!prepared.matches || networkMismatch}>
                <Icon name="shield" size={16} /> Sign &amp; send
              </Button>
            </div>
          </>
        )}

        {phase === "signing" && (
          <BusyPanel
            title="Signing and sending…"
            detail="Signing with your post-quantum key, then the relayer submits it to Stellar."
          />
        )}

        {phase === "unsure" && (
          <div className="stack center">
            <h2>We could not confirm your transfer</h2>
            <Alert kind="warn">
              Your signature was sent, but the reply was lost, so the transfer may still go through. Check
              your activity list before trying again, so you do not send it twice.
            </Alert>
            <div className="row row-center">
              <Button onClick={() => go("home")}>Check activity</Button>
            </div>
          </div>
        )}

        {phase === "done" && prepared && hash && info && (
          <div className="stack center">
            <div className="success-mark">
              <Icon name="check" size={28} />
            </div>
            <h2>{pending ? "Submitted — waiting for confirmation" : "Sent"}</h2>
            <p className="muted">
              {displayAmount(prepared.action.amount)} {prepared.action.token} to{" "}
              {contacts.nameOf(prepared.action.to) ?? shortAddress(prepared.action.to, 6, 6)}
            </p>
            {pending && (
              <Alert kind="info">
                Your transfer was sent and is waiting to be confirmed. It can take a minute. Do not send it
                again; follow it on the explorer or in your activity list.
              </Alert>
            )}
            <ExplorerLink href={`${info.explorer}/tx/${hash}`}>View transaction</ExplorerLink>
            <div className="row row-center">
              <Button variant="ghost" onClick={reset}>
                Send another
              </Button>
              <Button onClick={() => go("home")}>Back to vault</Button>
            </div>
          </div>
        )}
      </div>
    </Page>
  );
}
