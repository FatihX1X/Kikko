import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { tokensOf } from "../lib/tokens";
import { CoinLogo } from "../components/CoinLogo";
import {
  keyFingerprint,
  keyHash,
  signTreasuryApproval,
  toBase64,
  toHex,
  type Proposal,
  type TokenSymbol,
  type TreasuryResponse,
} from "@kikko/sdk";
import { useApp } from "../state";
import {
  Alert,
  AddressChip,
  BackLink,
  Button,
  CopyButton,
  ExplorerLink,
  Field,
  Icon,
  Page,
  Spinner,
} from "../components/ui";
import { displayAmount, errorMessage, nextPaint, relativeTime } from "../lib/format";
import { describeAction, formatId } from "../lib/describe";
import { relayer } from "../lib/config";
import { verifyTreasuryOnChain } from "../lib/chainRead";
import { useMounted } from "../lib/useMounted";
import { actionContext } from "../lib/signing";
import {
  assertProposalSafe,
  buildProposalAction,
  canApprove,
  canRetry,
  hasApproved,
  MAX_SIGNERS,
  parseSignerKeys,
  STATUS_TEXT,
} from "../lib/treasury";
import type { Action } from "@kikko/sdk";

const POLL_MS = 10_000;

export function Treasury() {
  const { session, go } = useApp();
  const mounted = useMounted();
  const publicKey = session!.keypair.publicKey;
  const myKeyB64 = useMemo(() => toBase64(publicKey), [publicKey]);
  const fingerprint = useMemo(() => keyFingerprint(publicKey), [publicKey]);
  const [open, setOpen] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [list, setList] = useState<string[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);

  const loadList = useCallback(async () => {
    try {
      const res = await relayer.treasuriesOf(publicKey);
      if (mounted.current) {
        setList(res.treasuries);
        setListError(null);
      }
    } catch (e) {
      if (mounted.current) setListError(errorMessage(e));
    }
  }, [publicKey, mounted]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  if (open) {
    return (
      <TreasuryView
        address={open}
        onBack={() => {
          setOpen(null);
          void loadList();
        }}
      />
    );
  }

  return (
    <Page>
      <div className="stack">
        <div className="panel stack">
          <BackLink onClick={() => go("home")} />
          <div className="panel-head">
            <h2>Treasury</h2>
            <p className="muted">
              A shared account that needs several people to approve each action. Every signer uses their own
              Kikko key.
            </p>
          </div>
        </div>

        <section className="panel stack">
          <div className="panel-head">
            <h3>Your signer key</h3>
            <p className="muted">Share this key with the people you want to create a treasury with.</p>
          </div>
          <textarea readOnly rows={4} value={myKeyB64} onFocus={(e) => e.currentTarget.select()} aria-label="Your signer key" />
          <div className="row">
            <CopyButton text={myKeyB64} label="Copy key" />
            <span className="muted small">
              Fingerprint <code className="fingerprint">{fingerprint}</code>
            </span>
          </div>
        </section>

        {creating ? (
          <CreateTreasury
            onCancel={() => setCreating(false)}
            onCreated={(address) => {
              setCreating(false);
              setOpen(address);
            }}
          />
        ) : (
          <section className="panel stack">
            <div className="panel-head">
              <h3>Your treasuries</h3>
            </div>
            {!list && !listError && <Spinner size={18} />}
            {listError && <Alert kind="error">{listError}</Alert>}
            {list && list.length === 0 && <p className="muted small">You are not part of a treasury yet.</p>}
            {list && list.length > 0 && (
              <ul className="plain-list">
                {list.map((a) => (
                  <li key={a} className="list-card row list-head">
                    <AddressChip address={a} />
                    <Button variant="ghost" onClick={() => setOpen(a)}>
                      Open
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            <div className="row">
              <Button onClick={() => setCreating(true)}>
                <Icon name="users" size={16} /> Create a treasury
              </Button>
              <Button variant="quiet" onClick={() => void loadList()}>
                <Icon name="refresh" size={16} /> Refresh
              </Button>
            </div>
          </section>
        )}
      </div>
    </Page>
  );
}

/* ------------------------------------------------------------------ */

function CreateTreasury({ onCancel, onCreated }: { onCancel: () => void; onCreated: (address: string) => void }) {
  const { session, info, offline, networkMismatch } = useApp();
  const mounted = useMounted();
  const [text, setText] = useState("");
  const [threshold, setThreshold] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inflight = useRef(false);

  const parsed = useMemo(() => parseSignerKeys(text, session!.keypair.publicKey), [text, session]);
  const total = parsed.error ? 1 : parsed.keys.length;
  const effective = Math.min(Math.max(threshold, 1), total);

  async function create() {
    if (inflight.current || parsed.error || !info) return;
    inflight.current = true;
    setBusy(true);
    setError(null);
    try {
      const res = await relayer.deployTreasury(parsed.keys, effective);
      // Never trust the service's answer: the treasury must exist on-chain with exactly these signers.
      await verifyTreasuryOnChain(info, res.address, {
        threshold: effective,
        signers: parsed.keys.map((k) => toHex(keyHash(k))),
      });
      if (mounted.current) onCreated(res.address);
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      inflight.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <section className="panel stack">
      <div className="panel-head">
        <h3>Create a treasury</h3>
        <p className="muted">
          Paste the other signers' keys, one per line. Your own key is added for you. Up to {MAX_SIGNERS} signers.
        </p>
      </div>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <Field
          label="Other signers' keys"
          error={text.trim() ? parsed.error : null}
          hint={`${total} ${total === 1 ? "signer" : "signers"} including you`}
        >
          <textarea
            rows={5}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="One key per line"
            spellCheck={false}
          />
        </Field>

        <div className="field">
          <span className="field-label">Approvals needed</span>
          <div className="segmented" role="radiogroup" aria-label="Approvals needed">
            {Array.from({ length: total }, (_, i) => i + 1).map((n) => (
              <button
                key={n}
                type="button"
                role="radio"
                aria-checked={effective === n}
                className={effective === n ? "on" : ""}
                onClick={() => setThreshold(n)}
              >
                {n}
              </button>
            ))}
          </div>
          <span className="field-hint">
            {effective} of {total} signers must approve each action.
          </span>
        </div>

        {error && <Alert kind="error">{error}</Alert>}
        <div className="row">
          <Button variant="ghost" type="button" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" busy={busy} disabled={!!parsed.error || offline || networkMismatch}>
            Create treasury
          </Button>
        </div>
      </form>
    </section>
  );
}

/* ------------------------------------------------------------------ */

type FormKind = "send" | "addSigner" | "removeSigner" | "setThreshold";
const FORM_LABEL: Record<FormKind, string> = {
  send: "Send",
  addSigner: "Add signer",
  removeSigner: "Remove signer",
  setThreshold: "Approvals needed",
};

function TreasuryView({ address, onBack }: { address: string; onBack: () => void }) {
  const { session, info, offline, networkMismatch } = useApp();
  const mounted = useMounted();
  const keypair = session!.keypair;
  const myId = useMemo(() => toHex(keyHash(keypair.publicKey)), [keypair]);
  const [tr, setTr] = useState<TreasuryResponse | null>(null);
  const [proposals, setProposals] = useState<Proposal[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [workingId, setWorkingId] = useState<string | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const inflight = useRef(false);
  const busyAction = useRef(false);

  const refresh = useCallback(async () => {
    if (inflight.current) return;
    inflight.current = true;
    try {
      const [t, p] = await Promise.all([relayer.treasury(address), relayer.proposals(address)]);
      if (!mounted.current) return;
      setTr(t);
      setProposals(p.proposals);
      setError(null);
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      inflight.current = false;
    }
  }, [address, mounted]);

  useEffect(() => {
    void refresh();
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, POLL_MS);
    return () => window.clearInterval(id);
  }, [refresh]);

  // The list comes from the service: check on Stellar that this is a Kikko treasury this key is part of.
  useEffect(() => {
    if (!info) return;
    let cancelled = false;
    verifyTreasuryOnChain(info, address)
      .then((rule) => {
        if (cancelled) return;
        setCheckError(rule.signers.includes(myId) ? null : "Your key is not a signer of this treasury on Stellar. Do not send anything to it.");
      })
      .catch((e) => !cancelled && setCheckError(errorMessage(e)));
    return () => {
      cancelled = true;
    };
  }, [info, address, myId]);

  const signers = tr?.signers ?? [];
  const isSigner = signers.some((s) => s.toLowerCase() === myId);
  const disabled = offline || networkMismatch;

  /** Checks a proposal against what the user expects, then signs and sends the approval. */
  async function approve(p: Proposal, expected?: Action) {
    if (!info) throw new Error("Not connected to the relayer");
    let latestLedger: number | undefined;
    try {
      latestLedger = (await relayer.health()).latestLedger;
    } catch {
      /* skip only the expiry bound */
    }
    assertProposalSafe(p, { treasury: address, ctx: actionContext(info), expected, latestLedger });
    await nextPaint();
    if (!mounted.current) throw new Error("Cancelled");
    const approval = signTreasuryApproval(p.authEntries, p.validUntilLedger, info.networkPassphrase, keypair);
    return relayer.approveProposal(p.id, approval);
  }

  async function guarded(id: string | null, fn: () => Promise<void>) {
    if (busyAction.current) return;
    busyAction.current = true;
    setWorkingId(id);
    setActionError(null);
    setNote(null);
    try {
      await fn();
    } catch (e) {
      if (mounted.current) setActionError(errorMessage(e));
    } finally {
      busyAction.current = false;
      if (mounted.current) setWorkingId(null);
      void refresh();
    }
  }

  async function propose(action: Action) {
    await guarded("new", async () => {
      const p = await relayer.propose(action);
      const res = await approve(p, action);
      if (mounted.current) setNote(res.status === "open" ? "Proposal created and approved." : `Proposal: ${STATUS_TEXT[res.status]}.`);
    });
  }

  const sorted = useMemo(
    () => [...(proposals ?? [])].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)),
    [proposals],
  );

  return (
    <Page>
      <div className="stack">
        <div className="panel stack">
          <BackLink onClick={onBack} />
          <div className="panel-head">
            <h2>Treasury</h2>
          </div>
          <div className="address-row">
            <AddressChip address={address} />
            {info && <ExplorerLink href={`${info.explorer}/contract/${address}`}>Explorer</ExplorerLink>}
          </div>
          {checkError ? (
            <Alert kind="error">{checkError}</Alert>
          ) : (
            <p className="muted small">
              To add funds, send XLM, USDC or EURC to this address, for example from your vault's Send screen.
            </p>
          )}
          {!tr && !error && <Spinner size={18} />}
          {error && <Alert kind="error">{error}</Alert>}
          {tr && (
            <>
              <div className="tokens">
                {tokensOf(info).map((t) => (
                  <div key={t} className="token-row">
                    <CoinLogo symbol={t} />
                    <div className="token-name">
                      <strong>{t}</strong>
                    </div>
                    <div className="token-amount">{displayAmount(tr.balances[t] ?? "0")}</div>
                  </div>
                ))}
              </div>
              <div className="kv">
                <span>Approvals needed</span>
                <strong>
                  {tr.threshold} of {tr.signers.length}
                </strong>
              </div>
            </>
          )}
        </div>

        {tr && (
          <section className="panel stack">
            <div className="panel-head">
              <h3>Signers</h3>
            </div>
            <ul className="plain-list">
              {tr.signers.map((s) => (
                <li key={s} className="kv">
                  <code>{formatId(s)}</code>
                  {s.toLowerCase() === myId ? <span className="tag">You</span> : <span />}
                </li>
              ))}
            </ul>
            {!isSigner && !checkError && <Alert kind="warn">Your key is not a signer of this treasury, so you can only look.</Alert>}
          </section>
        )}

        {tr && isSigner && (
          <ProposalForm
            tr={tr}
            address={address}
            disabled={disabled}
            busy={workingId === "new"}
            onSubmit={(a) => void propose(a)}
          />
        )}

        {actionError && <Alert kind="error">{actionError}</Alert>}
        {note && <Alert kind="success">{note}</Alert>}

        <section className="panel stack" aria-label="Proposals">
          <div className="panel-title">
            <h3>Proposals</h3>
            <button type="button" className="icon-btn" onClick={() => void refresh()} aria-label="Refresh proposals">
              <Icon name="refresh" size={16} />
            </button>
          </div>
          {!proposals && !error && <Spinner size={18} />}
          {proposals && sorted.length === 0 && <p className="muted small">No proposals yet.</p>}
          {sorted.length > 0 && (
            <ul className="plain-list">
              {sorted.map((p) => (
                <li key={p.id} className="list-card stack-sm">
                  <div className="row list-head">
                    <strong>{info ? describeAction(p.action) : p.action.type}</strong>
                    <span className={p.status === "failed" || p.status === "expired" ? "tag tag-bad" : p.status === "executed" ? "tag tag-ok" : "tag"}>
                      {STATUS_TEXT[p.status] ?? p.status}
                    </span>
                  </div>
                  <div className="kv">
                    <span>Approvals</span>
                    <span>
                      {p.approvals.length} / {p.threshold}
                    </span>
                  </div>
                  {p.approvals.length > 0 && (
                    <div className="kv kv-wrap">
                      <span>Approved by</span>
                      <span className="right">
                        {p.approvals
                          .map((a) => (a.signer.toLowerCase() === myId ? `${formatId(a.signer)} (You)` : formatId(a.signer)))
                          .join(", ")}
                      </span>
                    </div>
                  )}
                  <span className="muted small">{relativeTime(p.createdAt)}</span>
                  {p.pending && <p className="muted small">Waiting for confirmation…</p>}
                  {p.status === "failed" && p.error && <p className="field-error">{p.error}</p>}
                  <div className="row">
                    {canApprove(p, myId, signers) && (
                      <Button
                        busy={workingId === p.id}
                        disabled={disabled || !!workingId}
                        onClick={() =>
                          void guarded(p.id, async () => {
                            await approve(p);
                            if (mounted.current) setNote("Approval sent.");
                          })
                        }
                      >
                        <Icon name="check" size={16} /> Approve
                      </Button>
                    )}
                    {!canApprove(p, myId, signers) && hasApproved(p, myId) && (p.status === "open" || p.status === "failed") && (
                      <span className="muted small">You approved</span>
                    )}
                    {canRetry(p) && (
                      <Button
                        variant="ghost"
                        busy={workingId === `retry-${p.id}`}
                        disabled={disabled || !!workingId}
                        onClick={() =>
                          void guarded(`retry-${p.id}`, async () => {
                            await relayer.executeProposal(p.id);
                          })
                        }
                      >
                        Try again
                      </Button>
                    )}
                    {p.status === "executed" && p.hash && info && (
                      <ExplorerLink href={`${info.explorer}/tx/${p.hash}`}>View transaction</ExplorerLink>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </Page>
  );
}

/* ------------------------------------------------------------------ */

function ProposalForm({
  tr,
  address,
  disabled,
  busy,
  onSubmit,
}: {
  tr: TreasuryResponse;
  address: string;
  disabled: boolean;
  busy: boolean;
  onSubmit: (a: Action) => void;
}) {
  const { info } = useApp();
  const tokens = tokensOf(info);
  const [kind, setKind] = useState<FormKind>("send");
  const [token, setToken] = useState<TokenSymbol>("XLM");
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [keyText, setKeyText] = useState("");
  const [removeId, setRemoveId] = useState("");
  const [thr, setThr] = useState(tr.threshold);
  const [error, setError] = useState<string | null>(null);

  function submit() {
    setError(null);
    try {
      const treasury = address;
      const action =
        kind === "send"
          ? buildProposalAction({ kind: "send", treasury, token, to, amount })
          : kind === "addSigner"
            ? buildProposalAction({ kind: "addSigner", treasury, publicKey: keyText, currentSigners: tr.signers })
            : kind === "removeSigner"
              ? buildProposalAction({
                  kind: "removeSigner",
                  treasury,
                  signer: removeId,
                  currentSigners: tr.signers,
                  threshold: tr.threshold,
                })
              : buildProposalAction({ kind: "setThreshold", treasury, threshold: thr, signerCount: tr.signers.length });
      onSubmit(action);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <section className="panel stack">
      <div className="panel-head">
        <h3>New proposal</h3>
        <p className="muted">Your approval is added when you submit. Others approve from this screen.</p>
      </div>
      <div className="segmented wrap" role="tablist" aria-label="Proposal type">
        {(Object.keys(FORM_LABEL) as FormKind[]).map((k) => (
          <button key={k} type="button" role="tab" aria-selected={kind === k} className={kind === k ? "on" : ""} onClick={() => { setKind(k); setError(null); }}>
            {FORM_LABEL[k]}
          </button>
        ))}
      </div>

      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {kind === "send" && (
          <>
            <div className="field">
              <span className="field-label">Token</span>
              <div className="segmented" role="radiogroup" aria-label="Token">
                {tokens.map((t) => (
                  <button key={t} type="button" role="radio" aria-checked={token === t} className={token === t ? "on" : ""} onClick={() => setToken(t)}>
                    <CoinLogo symbol={t} size={20} decorative />
                    {t}
                  </button>
                ))}
              </div>
            </div>
            <Field label="Recipient">
              <input value={to} onChange={(e) => setTo(e.target.value)} placeholder="G… or C…" autoCapitalize="characters" autoCorrect="off" spellCheck={false} autoComplete="off" />
            </Field>
            <Field label="Amount">
              <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.0" autoComplete="off" />
            </Field>
          </>
        )}
        {kind === "addSigner" && (
          <Field label="New signer's key" hint="Paste the key they copied from their Treasury screen.">
            <textarea rows={4} value={keyText} onChange={(e) => setKeyText(e.target.value)} spellCheck={false} />
          </Field>
        )}
        {kind === "removeSigner" && (
          <div className="field">
            <span className="field-label">Signer to remove</span>
            <div className="stack-sm" role="radiogroup" aria-label="Signer to remove">
              {tr.signers.map((s) => (
                <label key={s} className="check">
                  <input type="radio" name="remove" checked={removeId === s} onChange={() => setRemoveId(s)} />
                  <code>{formatId(s)}</code>
                </label>
              ))}
            </div>
          </div>
        )}
        {kind === "setThreshold" && (
          <div className="field">
            <span className="field-label">Approvals needed</span>
            <div className="segmented" role="radiogroup" aria-label="Approvals needed">
              {Array.from({ length: tr.signers.length }, (_, i) => i + 1).map((n) => (
                <button key={n} type="button" role="radio" aria-checked={thr === n} className={thr === n ? "on" : ""} onClick={() => setThr(n)}>
                  {n}
                </button>
              ))}
            </div>
            <span className="field-hint">
              {thr} of {tr.signers.length} signers
            </span>
          </div>
        )}
        {error && <Alert kind="error">{error}</Alert>}
        <div>
          <Button type="submit" busy={busy} disabled={disabled || busy}>
            <Icon name="shield" size={16} /> Propose &amp; approve
          </Button>
        </div>
      </form>
    </section>
  );
}
